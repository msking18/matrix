/** @fileoverview Pure state controller for Vault model visibility drafts and multi-row selection. */

/**
 * Creates a pure-JS controller for draft model visibility and Shift/Ctrl+Cmd row selection.
 * @param {Array<{ id: string, isVisible?: boolean, isFree?: boolean }>} models
 */
export function createModelSelectionController(models) {
  const list = Array.isArray(models) ? models : [];
  const savedVisible = new Set(list.filter((m) => m.isVisible).map((m) => m.id));
  let draftVisible = new Set(savedVisible);
  let selectedIds = new Set();
  let anchorId = null;

  const setVis = (id, v) => (v ? draftVisible.add(id) : draftVisible.delete(id));
  const rangeSlice = (filteredIds, aId, bId) => {
    const a = filteredIds.indexOf(aId), b = filteredIds.indexOf(bId);
    return a >= 0 && b >= 0 ? filteredIds.slice(Math.min(a, b), Math.max(a, b) + 1) : null;
  };

  return {
    isVisible: (id) => draftVisible.has(id),
    isSelected: (id) => selectedIds.has(id),
    getSelectedCount: () => selectedIds.size,
    getVisibleCount: () => draftVisible.size,
    getDirtyCount: () => list.reduce((n, m) => n + (draftVisible.has(m.id) !== savedVisible.has(m.id) ? 1 : 0), 0),

    toggleVisibility(id, filteredIds, opts = {}) {
      const next = !draftVisible.has(id);
      const slice = opts.shiftKey && anchorId ? rangeSlice(filteredIds, anchorId, id) : null;
      if (slice) {
        for (const rid of slice) setVis(rid, next);
        selectedIds = new Set(slice);
      } else {
        setVis(id, next);
      }
      anchorId = id;
    },

    selectRow(id, filteredIds, opts = {}) {
      const slice = opts.shiftKey && anchorId ? rangeSlice(filteredIds, anchorId, id) : null;
      if (slice) {
        if (!(opts.ctrlKey || opts.metaKey)) selectedIds.clear();
        for (const rid of slice) selectedIds.add(rid);
      } else if (opts.ctrlKey || opts.metaKey) {
        if (selectedIds.has(id)) selectedIds.delete(id);
        else selectedIds.add(id);
        anchorId = id;
      } else if (selectedIds.size === 1 && selectedIds.has(id)) {
        selectedIds.clear();
      } else {
        selectedIds = new Set([id]);
        anchorId = id;
      }
    },

    setSelectedVisibility(visible) {
      for (const id of selectedIds) setVis(id, visible);
    },

    setFilteredVisibility(filteredIds, visible) {
      for (const id of filteredIds) setVis(id, visible);
    },

    selectFreeOnly() {
      draftVisible = new Set(list.filter((m) => m.isFree).map((m) => m.id));
    },

    selectAllFilteredRows(filteredIds) {
      selectedIds = new Set(filteredIds);
    },

    ensureRowSelectedForContext(id) {
      if (!selectedIds.has(id)) {
        selectedIds = new Set([id]);
        anchorId = id;
      }
    },

    getFilteredCheckState(filteredIds) {
      const total = filteredIds.length;
      if (total === 0) return { checked: false, indeterminate: false, checkedCount: 0, total: 0 };
      let checkedCount = 0;
      for (const id of filteredIds) if (draftVisible.has(id)) checkedCount += 1;
      return { checked: checkedCount === total, indeterminate: checkedCount > 0 && checkedCount < total, checkedCount, total };
    },

    clearSelection() {
      selectedIds.clear();
    },

    buildBulkPayload() {
      if (draftVisible.size === 0) return { mode: 'none' };
      if (draftVisible.size === list.length) return { mode: 'all' };
      return { visibleIds: [...draftVisible] };
    },

    commitSaved() {
      savedVisible.clear();
      for (const id of draftVisible) savedVisible.add(id);
      for (const m of list) m.isVisible = draftVisible.has(m.id);
    },

    resetDraft() {
      draftVisible = new Set(savedVisible);
      selectedIds.clear();
    },
  };
}
