"""Harbor BaseInstalledAgent adapter for Matrix CLI (`--output-format stream-json`)."""

from __future__ import annotations

import json
import os
import shlex
import sys
import tempfile
from pathlib import Path
from typing import Any

from harbor.agents.installed.base import BaseInstalledAgent, with_prompt_template
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

sys.path.insert(0, str(Path(__file__).resolve().parent))
from bundle_matrix import build_matrix_tarball  # noqa: E402

PROVIDER_ENV_VARS: dict[str, str] = {
    "openrouter": "OPENROUTER_API_KEY",
    "anthropic": "ANTHROPIC_API_KEY",
    "gemini": "GEMINI_API_KEY",
    "openai": "OPENAI_API_KEY",
    "groq": "GROQ_API_KEY",
    "mistral": "MISTRAL_API_KEY",
}


def parse_matrix_model(model_name: str | None) -> tuple[str, str]:
    """Parse `provider:model_id` or Harbor's `provider/model_id` into `(provider, model_id)`."""
    raw = (model_name or "").strip()
    if not raw:
        return ("openrouter", "deepseek/deepseek-v4.1-flash-1214")
    if ":" in raw:
        p, m = raw.split(":", 1)
        if p in PROVIDER_ENV_VARS or "/" in m:
            return (p.strip().lower(), m.strip())
    if "/" in raw:
        p, m = raw.split("/", 1)
        return (p.strip().lower(), m.strip())
    return ("openrouter", raw)


def parse_matrix_jsonl(jsonl_text: str) -> dict[str, Any]:
    """Extract token usage, cost, steps, tool errors, and reminder counts from Matrix JSONL."""
    metrics: dict[str, Any] = {
        "status": "UNKNOWN",
        "resolved_model_id": None,
        "steps": 0,
        "tool_calls": 0,
        "failed_tool_calls": 0,
        "reminders_fired": 0,
        "n_input_tokens": 0,
        "n_output_tokens": 0,
        "n_cache_tokens": 0,
        "cost_usd": 0.0,
    }
    in_burst = False
    for line in jsonl_text.splitlines():
        s = line.strip()
        if not s.startswith("{"):
            continue
        try:
            evt = json.loads(s)
        except json.JSONDecodeError:
            continue
        t = evt.get("eventType")
        p = evt.get("payload") or {}
        if t == "tool_start":
            if not in_burst:
                metrics["steps"] += 1
                in_burst = True
        elif t == "tool_result":
            in_burst = False
            metrics["tool_calls"] += 1
            if p.get("ok") is False:
                metrics["failed_tool_calls"] += 1
        elif t in ("assistant_delta", "thought_delta"):
            in_burst = False
        elif t == "status" and p.get("state") == "HARNESS_REMINDER":
            metrics["reminders_fired"] += 1
        elif t in ("turn_completed", "turn_error", "turn_aborted"):
            metrics["status"] = str(p.get("status") or t.upper())
            if isinstance(p.get("resolvedModelId"), str):
                metrics["resolved_model_id"] = p["resolvedModelId"]
            metrics["n_input_tokens"] = int(p.get("inputTokens") or 0)
            metrics["n_output_tokens"] = int(p.get("outputTokens") or 0)
            metrics["n_cache_tokens"] = int(p.get("cachedReadTokens") or 0)
            metrics["cost_usd"] = float(p.get("costUsd") or 0.0)
            if metrics["steps"] == 0:
                metrics["steps"] = 1
    return metrics


class MatrixHarborAgent(BaseInstalledAgent):
    """Runs Matrix CLI inside Harbor sandbox containers for Terminal-Bench & SWE-bench."""

    @staticmethod
    def name() -> str:
        return "matrix-cli"

    def version(self) -> str | None:
        return "0.1.0"

    async def install(self, environment: BaseEnvironment) -> None:
        await self.ensure_system_dependencies(environment, ("curl", "xz", "ca_certificates"))
        # Install Node 24 binary tarball if node is missing or < v24.
        node_check = (
            'NEED_NODE=1; '
            'if command -v node >/dev/null 2>&1; then '
            'MAJ=$(node -p "process.versions.node.split(\'.\')[0]" 2>/dev/null || echo 0); '
            '[ "$MAJ" -ge 24 ] && NEED_NODE=0; '
            'fi; '
            'if [ "$NEED_NODE" -eq 1 ]; then '
            'ARCH=$(uname -m); '
            'case "$ARCH" in x86_64|amd64) NARCH=x64;; aarch64|arm64) NARCH=arm64;; *) echo "Unsupported arch: $ARCH" >&2; exit 1;; esac; '
            'NODE_VER="v24.1.0"; '
            'curl -fsSL "https://nodejs.org/dist/${NODE_VER}/node-${NODE_VER}-linux-${NARCH}.tar.xz" -o /tmp/node.tar.xz && '
            'tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 && '
            'rm -f /tmp/node.tar.xz; '
            'fi; '
            'node -v'
        )
        await self.exec_as_root(environment, command=node_check)

        repo_root = Path(__file__).resolve().parents[2]
        with tempfile.TemporaryDirectory(prefix="matrix-harbor-bundle-") as tmp:
            tar_path = build_matrix_tarball(repo_root, Path(tmp) / "matrix-src.tar.gz")
            await environment.upload_file(tar_path, "/tmp/matrix-src.tar.gz")

        await self.exec_as_root(
            environment,
            command="rm -rf /opt/matrix && mkdir -p /opt/matrix && tar -xzf /tmp/matrix-src.tar.gz -C /opt/matrix && rm -f /tmp/matrix-src.tar.gz && chmod -R a+rX /opt/matrix",
        )

    @with_prompt_template
    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        provider, model_id = parse_matrix_model(self.model_name)
        env_var = PROVIDER_ENV_VARS.get(provider, f"{provider.upper()}_API_KEY")
        api_key = os.environ.get(env_var, "")
        if not api_key and provider not in ("ollama", "lm-studio", "llama-cpp", "vllm"):
            raise RuntimeError(f"Missing environment variable {env_var} for provider '{provider}'.")

        max_steps = str(self._extra_env.get("MATRIX_MAX_STEPS", "50") if hasattr(self, "_extra_env") and self._extra_env else "50")
        max_budget = str(self._extra_env.get("MATRIX_MAX_BUDGET_USD", "0.50") if hasattr(self, "_extra_env") and self._extra_env else "0.50")
        cli_bin = "/opt/matrix/apps/cli/src/bin.ts"

        setup_key_cmd = (
            f'mkdir -p /tmp/matrix-global /logs/agent && '
            f'if [ -n "${env_var}" ]; then '
            f'printf "%s" "${env_var}" | node --experimental-strip-types {cli_bin} keys add {shlex.quote(provider)} harbor --stdin --global-dir /tmp/matrix-global >/dev/null; '
            f'fi'
        )
        run_cmd = (
            f'{setup_key_cmd} && '
            f'node --experimental-strip-types {cli_bin} '
            f'-p {shlex.quote(instruction)} '
            f'--cwd "$(pwd)" '
            f'--global-dir /tmp/matrix-global '
            f'--provider {shlex.quote(provider)} '
            f'--model {shlex.quote(model_id)} '
            f'--permissions autonomous '
            f'--max-steps {shlex.quote(max_steps)} '
            f'--max-budget-usd {shlex.quote(max_budget)} '
            f'--no-web-search '
            f'--output-format stream-json '
            f'> /logs/agent/matrix.jsonl 2> /logs/agent/matrix.stderr.log'
        )
        run_env = {env_var: api_key} if api_key else {}
        try:
            await self.exec_as_agent(environment, command=run_cmd, env=run_env)
        finally:
            self.populate_context_post_run(context)

    def populate_context_post_run(self, context: AgentContext) -> None:
        log_path = self.logs_dir / "matrix.jsonl"
        if not log_path.exists():
            return
        m = parse_matrix_jsonl(log_path.read_text(encoding="utf-8", errors="replace"))
        context.n_input_tokens = m["n_input_tokens"]
        context.n_output_tokens = m["n_output_tokens"]
        context.n_cache_tokens = m["n_cache_tokens"]
        context.cost_usd = m["cost_usd"]
        context.metadata = {
            "framework": "matrix-cli",
            "status": m["status"],
            "resolved_model_id": m["resolved_model_id"],
            "steps": m["steps"],
            "tool_calls": m["tool_calls"],
            "failed_tool_calls": m["failed_tool_calls"],
            "reminders_fired": m["reminders_fired"],
        }
