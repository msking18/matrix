"""Unit tests for the Matrix Harbor adapter, model parser, tarball bundler, and log parser."""

from __future__ import annotations

import json
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from bundle_matrix import build_matrix_tarball
from harbor.agents.installed.base import BaseInstalledAgent
from harbor.models.agent.context import AgentContext
from matrix_agent import MatrixHarborAgent, parse_matrix_jsonl, parse_matrix_model


class TestMatrixHarborAdapter(unittest.TestCase):
    def test_subclass_and_name(self) -> None:
        self.assertTrue(issubclass(MatrixHarborAgent, BaseInstalledAgent))
        self.assertEqual(MatrixHarborAgent.name(), "matrix-cli")

    def test_parse_matrix_model(self) -> None:
        self.assertEqual(
            parse_matrix_model("openrouter/deepseek/deepseek-v4.1-flash-1214"),
            ("openrouter", "deepseek/deepseek-v4.1-flash-1214"),
        )
        self.assertEqual(
            parse_matrix_model("openrouter:openai/gpt-6-luna"),
            ("openrouter", "openai/gpt-6-luna"),
        )
        self.assertEqual(
            parse_matrix_model("anthropic/claude-haiku-5-5"),
            ("anthropic", "claude-haiku-5-5"),
        )
        self.assertEqual(
            parse_matrix_model("gemini/gemini-4-hydrogen"),
            ("gemini", "gemini-4-hydrogen"),
        )

    def test_build_matrix_tarball(self) -> None:
        repo_root = Path(__file__).resolve().parents[2]
        with tempfile.TemporaryDirectory() as tmp:
            out = build_matrix_tarball(repo_root, Path(tmp) / "matrix-src.tar.gz")
            self.assertTrue(out.exists())
            extract_dir = Path(tmp) / "extracted"
            extract_dir.mkdir()
            with tarfile.open(out, "r:gz") as tf:
                names = set(tf.getnames())
                tf.extractall(extract_dir, filter="data")
            self.assertIn("package.json", names)
            self.assertIn("apps/cli/src/bin.ts", names)
            self.assertIn("apps/desktop/src/main/security-options.ts", names)
            self.assertFalse(any("node_modules" in n or ".matrix" in n for n in names))
            proc = subprocess.run(
                ["node", "--experimental-strip-types", str(extract_dir / "apps/cli/src/bin.ts"), "--help"],
                capture_output=True, text=True, check=True,
            )
            self.assertIn("matrix", proc.stdout.lower())

    def test_populate_context_post_run(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            logs_dir = Path(tmp)
            jsonl = "\n".join([
                json.dumps({"eventType": "tool_start", "toolName": "read_file"}),
                json.dumps({"eventType": "tool_result", "payload": {"ok": True}}),
                json.dumps({"eventType": "status", "payload": {"state": "HARNESS_REMINDER"}}),
                json.dumps({"eventType": "tool_start", "toolName": "edit_file"}),
                json.dumps({"eventType": "tool_result", "payload": {"ok": False}}),
                json.dumps({
                    "eventType": "turn_completed",
                    "payload": {
                        "status": "COMPLETED",
                        "resolvedModelId": "deepseek/deepseek-v4.1-flash-1214",
                        "inputTokens": 12000,
                        "outputTokens": 450,
                        "cachedReadTokens": 8000,
                        "costUsd": 0.0042,
                    },
                }),
            ])
            (logs_dir / "matrix.jsonl").write_text(jsonl, encoding="utf-8")

            agent = MatrixHarborAgent(logs_dir=logs_dir, model_name="openrouter/deepseek/deepseek-v4.1-flash-1214")
            ctx = AgentContext()
            agent.populate_context_post_run(ctx)

            self.assertEqual(ctx.n_input_tokens, 12000)
            self.assertEqual(ctx.n_output_tokens, 450)
            self.assertEqual(ctx.n_cache_tokens, 8000)
            self.assertAlmostEqual(ctx.cost_usd or 0.0, 0.0042)
            self.assertEqual(ctx.metadata["steps"], 2)
            self.assertEqual(ctx.metadata["failed_tool_calls"], 1)
            self.assertEqual(ctx.metadata["reminders_fired"], 1)


if __name__ == "__main__":
    unittest.main()
