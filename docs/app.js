// ===== State =====
const state = {
  baseDirectory: null,
  recursive: true,
  allImages: [],       // All PNG paths found
  filteredImages: [],  // After filters/exclusions
  metadata: null,      // Persisted metadata
  activeTags: new Set(),
  untaggedFilter: false,
  searchQuery: '',
  selectedImages: new Set(),
  lastClickedIndex: -1,  // for shift+click range select
  allTags: new Map(),    // tag -> count
  zoomLevel: 1,
  dimensions: {},      // path -> { width, height, fileSize, modified }
  dimFilter: null,     // null = no filter, or { min, max } on max(w,h)
  sortBy: 'name',      // 'name', 'path', 'size', 'dimensions', 'modified'
  sortDir: 'asc',      // 'asc' or 'desc'
  viewMode: 'grid',
  capturedRegions: [], // { imageData, width, height, sourceName, id }
};

let grid = null;
let saveTimeout = null;
const SEARCH_DEBOUNCE_MS = 500;
let searchDebounce = null;
let keyNavCursor = -1; // Tracks keyboard navigation position (separate from selection anchor)
let recentImagesCollapsed = false;

// ===== Config Accessors =====
// All rule/tag access goes through the active config
function activeConfig() {
  const name = state.metadata?.activeConfig || 'Default';
  if (!state.metadata.configs) state.metadata.configs = {};
  if (!state.metadata.configs[name]) {
    state.metadata.configs[name] = { autoTagRules: [], excludePatterns: [], excludedFiles: [], tags: {} };
  }
  return state.metadata.configs[name];
}

function migrateMetadata(m) {
  // Migrate flat metadata to configs model
  if (m.configs) return m;
  const config = {
    autoTagRules: m.autoTagRules || [],
    excludePatterns: m.excludePatterns || [],
    excludedFiles: m.excludedFiles || [],
    tags: m.tags || {},
  };
  m.configs = { 'Default': config };
  m.activeConfig = 'Default';
  // Remove old top-level keys
  delete m.autoTagRules;
  delete m.excludePatterns;
  delete m.excludedFiles;
  delete m.tags;
  return m;
}
let cachedVisibleImages = null; // images after excludes, before tag/search filters
let lowercaseIndex = null; // Map<imagePath, lowercasedPath> for fast search
let lowercaseBasenameIndex = null; // Map<imagePath, lowercased file name>
const cachedImageTags = new Map();
const cachedLowercaseImageTags = new Map();
let cachedAutoTagRules = null;
let cachedTagSummary = null;
let renderedTagSummary = null;

// ===== Tag Colors =====
function tagColor(tag) {
  let hash = 0;
  for (let i = 0; i < tag.length; i++) {
    hash = tag.charCodeAt(i) + ((hash << 5) - hash);
  }
  const hue = Math.abs(hash % 360);
  return `hsl(${hue}, 55%, 55%)`;
}

function tagBg(tag) {
  let hash = 0;
  for (let i = 0; i < tag.length; i++) {
    hash = tag.charCodeAt(i) + ((hash << 5) - hash);
  }
  const hue = Math.abs(hash % 360);
  return `hsla(${hue}, 55%, 55%, 0.15)`;
}

// ===== Virtual Grid =====
class VirtualGrid {
  constructor(container, options = {}) {
    this.container = container;
    this.cellWidth = options.cellWidth || 140;
    this.cellHeight = options.cellHeight || 160;
    this.gap = options.gap || 8;
    this.padding = options.padding || 8;
    this.bufferRows = options.bufferRows || 4;
    this.mode = options.mode || 'grid';
    this.items = [];
    this.onCellRender = options.onCellRender || (() => {});
    this.onCellClick = options.onCellClick || (() => {});
    this.onCellDblClick = options.onCellDblClick || (() => {});

    this.scrollEl = document.createElement('div');
    this.scrollEl.className = 'virtual-grid-scroll';
    this.spacer = document.createElement('div');
    this.spacer.className = 'virtual-grid-spacer';
    this.scrollEl.appendChild(this.spacer);
    this.container.appendChild(this.scrollEl);

    this.renderedCells = new Map();
    this.prevStartRow = -1;
    this.prevEndRow = -1;
    this.prevCols = 0;
    this._rafPending = false;

    this.scrollEl.addEventListener('scroll', () => this._scheduleUpdate());
    this._ro = new ResizeObserver(() => {
      this.prevCols = 0; // Force re-render on resize
      this._scheduleUpdate();
    });
    this._ro.observe(this.scrollEl);
  }

  _scheduleUpdate() {
    if (!this._rafPending) {
      this._rafPending = true;
      requestAnimationFrame(() => {
        this._rafPending = false;
        this.update();
      });
    }
  }

  setItems(items) {
    galleryHoverPreview?.hide();
    this.items = items;
    this.scrollEl.scrollTop = 0;
    // Clear all rendered cells
    for (const el of this.renderedCells.values()) el.remove();
    this.renderedCells.clear();
    this.prevStartRow = -1;
    this.prevEndRow = -1;
    this.update();
  }

  refreshCell(index) {
    galleryHoverPreview?.hide();
    const el = this.renderedCells.get(index);
    if (el) {
      const newEl = el.cloneNode(false);
      newEl.className = 'grid-cell' + (this.mode === 'list' ? ' list-row' : '');
      newEl.style.cssText = el.style.cssText;
      this.onCellRender(newEl, this.items[index], index);
      newEl.addEventListener('click', (e) => this.onCellClick(this.items[index], index, e));
      newEl.addEventListener('dblclick', (e) => this.onCellDblClick(this.items[index], index, e));
      el.replaceWith(newEl);
      this.renderedCells.set(index, newEl);
    }
  }

  update() {
    const width = this.scrollEl.clientWidth - this.padding * 2;
    const height = this.scrollEl.clientHeight;
    const scrollTop = this.scrollEl.scrollTop;

    const cols = this.mode === 'list' ? 1 : Math.max(1, Math.floor((width + this.gap) / (this.cellWidth + this.gap)));
    const rows = Math.ceil(this.items.length / cols);
    const rowHeight = this.cellHeight + this.gap;
    const totalHeight = rows * rowHeight + this.padding * 2;

    this.spacer.style.height = totalHeight + 'px';

    const startRow = Math.max(0, Math.floor(scrollTop / rowHeight) - this.bufferRows);
    const endRow = Math.min(rows, Math.ceil((scrollTop + height) / rowHeight) + this.bufferRows);

    if (startRow === this.prevStartRow && endRow === this.prevEndRow && cols === this.prevCols) {
      return;
    }

    // Determine visible indices
    const visible = new Set();
    for (let r = startRow; r < endRow; r++) {
      for (let c = 0; c < cols; c++) {
        const idx = r * cols + c;
        if (idx < this.items.length) visible.add(idx);
      }
    }

    // Remove cells no longer visible
    for (const [idx, el] of this.renderedCells) {
      if (!visible.has(idx)) {
        galleryHoverPreview?.hide();
        el.remove();
        this.renderedCells.delete(idx);
      }
    }

    // Add new cells
    const leftOffset = this.padding;
    const topOffset = this.padding;
    for (let r = startRow; r < endRow; r++) {
      for (let c = 0; c < cols; c++) {
        const idx = r * cols + c;
        if (idx >= this.items.length) break;
        if (this.renderedCells.has(idx)) {
          // Reposition if columns changed
          if (cols !== this.prevCols || this.mode === 'list') {
            const el = this.renderedCells.get(idx);
            el.style.left = (leftOffset + c * (this.cellWidth + this.gap)) + 'px';
            el.style.top = (topOffset + r * rowHeight) + 'px';
            el.style.width = (this.mode === 'list' ? Math.max(0, width) : this.cellWidth) + 'px';
          }
          continue;
        }

        const cell = document.createElement('div');
        cell.className = 'grid-cell' + (this.mode === 'list' ? ' list-row' : '');
        cell.style.position = 'absolute';
        cell.style.left = (leftOffset + c * (this.cellWidth + this.gap)) + 'px';
        cell.style.top = (topOffset + r * rowHeight) + 'px';
        cell.style.width = (this.mode === 'list' ? Math.max(0, width) : this.cellWidth) + 'px';
        cell.style.height = this.cellHeight + 'px';

        this.onCellRender(cell, this.items[idx], idx);
        cell.addEventListener('click', (e) => this.onCellClick(this.items[idx], idx, e));
        cell.addEventListener('dblclick', (e) => this.onCellDblClick(this.items[idx], idx, e));

        this.spacer.appendChild(cell);
        this.renderedCells.set(idx, cell);
      }
    }

    this.prevStartRow = startRow;
    this.prevEndRow = endRow;
    this.prevCols = cols;
    this.cols = cols;
  }

  scrollToTop() {
    this.scrollEl.scrollTop = 0;
  }

  setMode(mode) {
    if (this.mode === mode) return;
    this.mode = mode;
    this.cellHeight = mode === 'list' ? 40 : 160;
    this.gap = mode === 'list' ? 2 : 8;
    this.container.classList.toggle('list-mode', mode === 'list');
    this.setItems(this.items);
  }

  scrollToIndex(index) {
    const cols = this.cols || Math.max(1, Math.floor((this.scrollEl.clientWidth - this.padding * 2 + this.gap) / (this.cellWidth + this.gap)));
    const row = Math.floor(index / cols);
    const rowHeight = this.cellHeight + this.gap;
    const cellTop = this.padding + row * rowHeight;
    const cellBottom = cellTop + this.cellHeight;
    const scrollTop = this.scrollEl.scrollTop;
    const viewHeight = this.scrollEl.clientHeight;

    if (cellTop < scrollTop) {
      this.scrollEl.scrollTop = cellTop - this.padding;
    } else if (cellBottom > scrollTop + viewHeight) {
      this.scrollEl.scrollTop = cellBottom - viewHeight + this.padding;
    }
  }

  destroy() {
    this._ro.disconnect();
  }
}

// ===== Filtering =====
function invalidateVisibleCache() {
  cachedVisibleImages = null;
  invalidateTagCache();
}

function invalidateTagCache(imagePaths) {
  if (imagePaths) {
    for (const path of imagePaths) {
      cachedImageTags.delete(path);
      cachedLowercaseImageTags.delete(path);
    }
  } else {
    cachedImageTags.clear();
    cachedLowercaseImageTags.clear();
    cachedAutoTagRules = null;
  }
  cachedTagSummary = null;
}

function getVisibleImages() {
  if (cachedVisibleImages) return cachedVisibleImages;
  const excludeSet = new Set(activeConfig().excludedFiles || []);
  const excludePatterns = activeConfig().excludePatterns || [];
  const hasExcludes = excludePatterns.length > 0;

  cachedVisibleImages = state.allImages.filter(img => {
    if (excludeSet.has(img)) return false;
    if (hasExcludes) {
      const rel = relativePath(img);
      for (const pat of excludePatterns) {
        if (globMatch(rel, pat) || globMatch(img, pat)) return false;
      }
    }
    return true;
  });
  return cachedVisibleImages;
}

// ===== Sheet Composer =====
const composer = {
  open: false,
  canvasW: 256,
  canvasH: 256,
  snap: 16,
  stickers: [], // { id, imageData, x, y, w, h }
  selectedId: null,
  dragging: false,
  dragOffX: 0,
  dragOffY: 0,
  displayScale: 1,
};

function openComposer() {
  composer.open = true;
  document.getElementById('composer').classList.remove('hidden');
  renderFilmstrip();
  resizeComposerCanvas();
  renderComposer();
}

function closeComposer() {
  composer.open = false;
  document.getElementById('composer').classList.add('hidden');
}

function resizeComposerCanvas() {
  const canvas = document.getElementById('composer-canvas');
  // Display at 2x or fit to workspace, whichever is smaller
  const workspace = canvas.parentElement;
  const maxW = workspace.clientWidth - 40;
  const maxH = workspace.clientHeight - 40;
  const fitScale = Math.min(maxW / composer.canvasW, maxH / composer.canvasH, 3);
  composer.displayScale = Math.max(1, Math.floor(fitScale));
  canvas.width = composer.canvasW;
  canvas.height = composer.canvasH;
  canvas.style.width = composer.canvasW * composer.displayScale + 'px';
  canvas.style.height = composer.canvasH * composer.displayScale + 'px';
}

function renderComposer() {
  const canvas = document.getElementById('composer-canvas');
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;

  // Clear with transparent
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  // Draw grid
  if (composer.snap > 1) {
    ctx.strokeStyle = 'rgba(255,255,255,0.06)';
    ctx.lineWidth = 1;
    for (let x = 0; x <= canvas.width; x += composer.snap) {
      ctx.beginPath();
      ctx.moveTo(x + 0.5, 0);
      ctx.lineTo(x + 0.5, canvas.height);
      ctx.stroke();
    }
    for (let y = 0; y <= canvas.height; y += composer.snap) {
      ctx.beginPath();
      ctx.moveTo(0, y + 0.5);
      ctx.lineTo(canvas.width, y + 0.5);
      ctx.stroke();
    }
  }

  // Draw stickers
  for (const s of composer.stickers) {
    const tempCanvas = document.createElement('canvas');
    tempCanvas.width = s.w;
    tempCanvas.height = s.h;
    tempCanvas.getContext('2d').putImageData(s.imageData, 0, 0);
    ctx.drawImage(tempCanvas, s.x, s.y);

    // Selection highlight
    if (s.stickerId === composer.selectedId) {
      ctx.strokeStyle = 'rgba(88, 166, 255, 0.9)';
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 2]);
      ctx.strokeRect(s.x - 0.5, s.y - 0.5, s.w + 1, s.h + 1);
      ctx.setLineDash([]);
    }
  }
}

function composerHitTest(px, py) {
  // Reverse order = topmost first
  for (let i = composer.stickers.length - 1; i >= 0; i--) {
    const s = composer.stickers[i];
    if (px >= s.x && px < s.x + s.w && py >= s.y && py < s.y + s.h) {
      return s;
    }
  }
  return null;
}

function composerSnap(val) {
  if (composer.snap <= 1) return val;
  return Math.round(val / composer.snap) * composer.snap;
}

function addStickerFromCapture(capture) {
  const stickerId = capture.id + '-' + Date.now().toString(36);
  composer.stickers.push({
    stickerId,
    captureId: capture.id,
    imageData: capture.imageData,
    x: 0,
    y: 0,
    w: capture.width,
    h: capture.height,
  });
  composer.selectedId = stickerId;
  renderComposer();
  updateFilmstripBadges();
}

function renderFilmstrip() {
  const strip = document.getElementById('composer-filmstrip');
  strip.innerHTML = '';
  for (const cap of state.capturedRegions) {
    const item = document.createElement('div');
    item.className = 'filmstrip-item';
    item.title = `${cap.sourceName} (${cap.width}x${cap.height})`;

    // Thumbnail
    const thumbCanvas = document.createElement('canvas');
    thumbCanvas.width = cap.width;
    thumbCanvas.height = cap.height;
    thumbCanvas.getContext('2d').putImageData(cap.imageData, 0, 0);
    item.appendChild(thumbCanvas);

    // Info
    const info = document.createElement('div');
    info.className = 'filmstrip-item-info';
    info.textContent = `${cap.width}x${cap.height}`;
    item.appendChild(info);

    // Placement badge
    const badge = document.createElement('div');
    badge.className = 'filmstrip-item-badge';
    badge.dataset.capId = cap.id;
    badge.style.display = 'none';
    item.appendChild(badge);

    // Delete button
    const del = document.createElement('button');
    del.className = 'filmstrip-item-delete';
    del.textContent = '\u00d7';
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      state.capturedRegions = state.capturedRegions.filter(c => c.id !== cap.id);
      composer.stickers = composer.stickers.filter(s => s.captureId !== cap.id);
      if (composer.stickers.every(s => s.stickerId !== composer.selectedId)) composer.selectedId = null;
      updateComposerBadge();
      renderFilmstrip();
      renderComposer();
      updateFilmstripBadges();
    });
    item.appendChild(del);

    // Click to place another copy on canvas
    item.addEventListener('click', () => {
      if (cap.width > composer.canvasW || cap.height > composer.canvasH) {
        if (!confirm(`This region (${cap.width}x${cap.height}) is larger than the canvas (${composer.canvasW}x${composer.canvasH}). Place it anyway?`)) return;
      }
      addStickerFromCapture(cap);
    });

    strip.appendChild(item);
  }
}

function updateFilmstripBadges() {
  const badges = document.querySelectorAll('.filmstrip-item-badge');
  for (const badge of badges) {
    const capId = badge.dataset.capId;
    const count = composer.stickers.filter(s => s.captureId === capId).length;
    if (count === 0) {
      badge.style.display = 'none';
    } else if (count === 1) {
      badge.style.display = '';
      badge.textContent = '\u2713';
    } else {
      badge.style.display = '';
      badge.textContent = count;
    }
  }
}

function setupComposer() {
  const canvas = document.getElementById('composer-canvas');
  const wInput = document.getElementById('composer-w');
  const hInput = document.getElementById('composer-h');
  const presetSel = document.getElementById('composer-preset');
  const snapSel = document.getElementById('composer-snap');

  document.getElementById('btn-composer').addEventListener('click', openComposer);
  document.getElementById('composer-close').addEventListener('click', closeComposer);

  // Canvas size controls
  function updateCanvasSize() {
    composer.canvasW = Math.max(1, Math.min(4096, parseInt(wInput.value) || 256));
    composer.canvasH = Math.max(1, Math.min(4096, parseInt(hInput.value) || 256));
    wInput.value = composer.canvasW;
    hInput.value = composer.canvasH;
    resizeComposerCanvas();
    renderComposer();
  }
  wInput.addEventListener('change', updateCanvasSize);
  hInput.addEventListener('change', updateCanvasSize);
  presetSel.addEventListener('change', () => {
    const v = parseInt(presetSel.value);
    if (v) {
      wInput.value = v;
      hInput.value = v;
      updateCanvasSize();
    }
  });
  snapSel.addEventListener('change', () => {
    composer.snap = parseInt(snapSel.value) || 1;
    renderComposer();
  });

  // Canvas mouse interactions
  canvas.addEventListener('mousedown', (e) => {
    const rect = canvas.getBoundingClientRect();
    const px = Math.floor((e.clientX - rect.left) / composer.displayScale);
    const py = Math.floor((e.clientY - rect.top) / composer.displayScale);

    const hit = composerHitTest(px, py);
    if (hit) {
      composer.selectedId = hit.stickerId;
      composer.dragging = true;
      composer.dragOffX = px - hit.x;
      composer.dragOffY = py - hit.y;
      // Move to top
      const idx = composer.stickers.indexOf(hit);
      composer.stickers.splice(idx, 1);
      composer.stickers.push(hit);
      canvas.style.cursor = 'grabbing';
    } else {
      composer.selectedId = null;
    }
    renderComposer();
  });

  canvas.addEventListener('mousemove', (e) => {
    if (!composer.dragging) {
      const rect = canvas.getBoundingClientRect();
      const px = Math.floor((e.clientX - rect.left) / composer.displayScale);
      const py = Math.floor((e.clientY - rect.top) / composer.displayScale);
      canvas.style.cursor = composerHitTest(px, py) ? 'grab' : 'default';
      return;
    }
    const rect = canvas.getBoundingClientRect();
    const px = Math.floor((e.clientX - rect.left) / composer.displayScale);
    const py = Math.floor((e.clientY - rect.top) / composer.displayScale);
    const sticker = composer.stickers.find(s => s.stickerId === composer.selectedId);
    if (sticker) {
      sticker.x = composerSnap(px - composer.dragOffX);
      sticker.y = composerSnap(py - composer.dragOffY);
      renderComposer();
    }
  });

  canvas.addEventListener('mouseup', () => {
    if (composer.dragging) {
      composer.dragging = false;
      canvas.style.cursor = 'grab';
    }
  });

  canvas.addEventListener('mouseleave', () => {
    if (composer.dragging) {
      composer.dragging = false;
      canvas.style.cursor = 'default';
    }
  });

  // Delete key removes selected sticker
  document.addEventListener('keydown', (e) => {
    if (!composer.open) return;
    if (e.key === 'Escape') { closeComposer(); return; }
    if ((e.key === 'Delete' || e.key === 'Backspace') && composer.selectedId) {
      const inInput = document.activeElement?.tagName === 'INPUT';
      if (inInput) return;
      composer.stickers = composer.stickers.filter(s => s.stickerId !== composer.selectedId);
      composer.selectedId = null;
      renderComposer();
      updateFilmstripBadges();
    }
  });

  // Export as PNG
  document.getElementById('composer-export').addEventListener('click', () => {
    if (composer.stickers.length === 0) return;

    // Render to an offscreen canvas at exact pixel dimensions
    const offscreen = document.createElement('canvas');
    offscreen.width = composer.canvasW;
    offscreen.height = composer.canvasH;
    const ctx = offscreen.getContext('2d');
    ctx.imageSmoothingEnabled = false;

    for (const s of composer.stickers) {
      const temp = document.createElement('canvas');
      temp.width = s.w;
      temp.height = s.h;
      temp.getContext('2d').putImageData(s.imageData, 0, 0);
      ctx.drawImage(temp, s.x, s.y);
    }

    const defaultName = `composed_sheet_${composer.canvasW}x${composer.canvasH}.png`;

    offscreen.toBlob(async (blob) => {
      if (!blob) return;
      const btn = document.getElementById('composer-export');
      if (window.api.saveFileDialog) {
        const buffer = await blob.arrayBuffer();
        const result = await window.api.saveFileDialog(defaultName, new Uint8Array(buffer));
        if (result) {
          btn.textContent = 'Saved!';
          setTimeout(() => { btn.textContent = 'Export PNG'; }, 1500);
        }
      } else {
        try {
          await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
          btn.textContent = 'Copied!';
          setTimeout(() => { btn.textContent = 'Export PNG'; }, 1500);
        } catch {
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = defaultName;
          a.click();
          URL.revokeObjectURL(url);
          btn.textContent = 'Downloaded!';
          setTimeout(() => { btn.textContent = 'Export PNG'; }, 1500);
        }
      }
    }, 'image/png');
  });

  // Clear all
  document.getElementById('composer-clear').addEventListener('click', () => {
    composer.stickers = [];
    composer.selectedId = null;
    renderComposer();
    updateFilmstripBadges();
  });
}

function cancelPendingSearch() {
  clearTimeout(searchDebounce);
  searchDebounce = null;
}

// ===== Saved Searches =====
function saveCurrentView() {
  const name = prompt('Name this saved view:');
  if (!name || !name.trim()) return;
  if (!state.metadata.savedSearches) state.metadata.savedSearches = [];
  const view = {
    name: name.trim(),
    searchQuery: state.searchQuery || '',
    activeTags: [...state.activeTags],
    untaggedFilter: state.untaggedFilter,
    dimFilter: state.dimFilter ? { ...state.dimFilter } : null,
    sortBy: state.sortBy,
    sortDir: state.sortDir,
  };
  // Replace if same name exists
  state.metadata.savedSearches = state.metadata.savedSearches.filter(s => s.name !== view.name);
  state.metadata.savedSearches.push(view);
  scheduleSave();
  renderSavedSearches();
}

function restoreSavedView(view) {
  cancelPendingSearch();
  state.searchQuery = view.searchQuery || '';
  // Older saved views stored one tag (or Untagged) in currentFilter.
  state.activeTags = new Set(Array.isArray(view.activeTags)
    ? view.activeTags
    : view.currentFilter && !['all', 'untagged'].includes(view.currentFilter)
      ? [view.currentFilter] : []);
  state.untaggedFilter = Array.isArray(view.activeTags)
    ? Boolean(view.untaggedFilter)
    : view.currentFilter === 'untagged';
  if (state.untaggedFilter) state.activeTags.clear();
  state.dimFilter = view.dimFilter || null;
  state.sortBy = view.sortBy || 'name';
  state.sortDir = view.sortDir || 'asc';

  // Update UI to match
  document.getElementById('search-input').value = state.searchQuery;
  document.getElementById('btn-search-clear').classList.toggle('hidden', !state.searchQuery);
  activateFilter();
  updateDimFilterUI();

  // Update sort UI
  const sortSelect = document.getElementById('sort-by');
  const sortDirBtn = document.getElementById('sort-dir');
  if (sortSelect) sortSelect.value = state.sortBy;
  if (sortDirBtn) sortDirBtn.textContent = state.sortDir === 'asc' ? '\u25B2' : '\u25BC';
  updatePathHeader();

  updateGrid();
  renderSavedSearches();
}

function deleteSavedSearch(name) {
  if (!state.metadata.savedSearches) return;
  state.metadata.savedSearches = state.metadata.savedSearches.filter(s => s.name !== name);
  scheduleSave();
  renderSavedSearches();
}

function renderSavedSearches() {
  const section = document.getElementById('saved-searches');
  const list = document.getElementById('saved-searches-list');
  const searches = state.metadata?.savedSearches || [];

  // Always show section (so + button is accessible), but hide list if empty
  section.classList.remove('hidden');
  list.innerHTML = '';

  for (const s of searches) {
    const item = document.createElement('div');
    item.className = 'saved-search-item';
    const nameEl = document.createElement('span');
    nameEl.className = 'saved-search-name';
    nameEl.textContent = s.name;
    nameEl.title = buildSavedSearchTooltip(s);
    const delBtn = document.createElement('button');
    delBtn.className = 'saved-search-delete';
    delBtn.textContent = '\u00d7';
    delBtn.title = 'Delete saved view';
    delBtn.addEventListener('click', (e) => { e.stopPropagation(); deleteSavedSearch(s.name); });
    item.appendChild(nameEl);
    item.appendChild(delBtn);
    item.addEventListener('click', () => restoreSavedView(s));
    list.appendChild(item);
  }
}

function buildSavedSearchTooltip(s) {
  const parts = [];
  if (s.searchQuery) parts.push(`Search: ${relativePath(s.searchQuery)}`);
  const tags = Array.isArray(s.activeTags) ? s.activeTags
    : s.currentFilter && !['all', 'untagged'].includes(s.currentFilter) ? [s.currentFilter] : [];
  if (tags.length) parts.push(`Tags: ${tags.join(', ')}`);
  if (s.untaggedFilter || s.currentFilter === 'untagged') parts.push('Untagged');
  if (s.dimFilter) parts.push(`Size: ${s.dimFilter.min}-${s.dimFilter.max}`);
  if (s.sortBy !== 'name') parts.push(`Sort: ${s.sortBy}`);
  return parts.join(' | ') || 'All images';
}

// ===== Search History =====
function addSearchHistory(query) {
  if (!query.trim() || !state.metadata) return;
  if (!state.metadata.searchHistory) state.metadata.searchHistory = [];
  state.metadata.searchHistory = [query.trim(), ...state.metadata.searchHistory.filter(q => q !== query.trim())].slice(0, 15);
  scheduleSave();
}

function showSearchHistory() {
  const history = state.metadata?.searchHistory || [];
  const container = document.getElementById('search-history');
  if (history.length === 0) { container.classList.add('hidden'); return; }
  container.classList.remove('hidden');
  container.innerHTML = '';
  for (const q of history) {
    const item = document.createElement('div');
    item.className = 'search-history-item';
    const text = document.createElement('span');
    text.className = 'search-hist-text';
    text.textContent = q;
    item.appendChild(text);
    item.addEventListener('click', () => {
      cancelPendingSearch();
      const input = document.getElementById('search-input');
      input.value = q;
      state.searchQuery = q;
      document.getElementById('btn-search-clear').classList.remove('hidden');
      container.classList.add('hidden');
      updateGrid();
    });
    container.appendChild(item);
  }
  const clearRow = document.createElement('div');
  clearRow.className = 'search-history-clear';
  clearRow.textContent = 'Clear History';
  clearRow.addEventListener('click', () => {
    state.metadata.searchHistory = [];
    scheduleSave();
    container.classList.add('hidden');
  });
  container.appendChild(clearRow);
}

function hideSearchHistory() {
  document.getElementById('search-history').classList.add('hidden');
}

// ===== Omni Search Parser =====
// Long and short prefixes share this table with the search help window.
const DIM_PRESETS = {
  tiny: { min: 0, max: 32 },
  small: { min: 33, max: 64 },
  med: { min: 65, max: 128 },
  medium: { min: 65, max: 128 },
  lg: { min: 129, max: 256 },
  large: { min: 129, max: 256 },
  xl: { min: 257, max: Infinity },
};

const SEARCH_FILTERS = [
  { key: 'names', long: 'name', short: 'n', example: 'name:card', description: 'File name only' },
  { key: 'tags', long: 'tag', short: 't', example: 'tag:hero', description: 'Image tags' },
  { key: 'dims', long: 'size', short: 's', example: 'size:small', description: 'Width or height' },
  { key: 'dateFilter', long: 'date', short: 'd', example: 'date:week', description: 'Date modified' },
  { key: 'fileTypes', long: 'type', short: 'f', example: 'type:png', description: 'File extension' },
];
const SEARCH_FILTER_BY_ALIAS = new Map(SEARCH_FILTERS.flatMap(filter => [
  [filter.long, filter], [filter.short, filter],
]));

function parseSearchQuery(raw) {
  const result = {
    text: '', textTerms: [], excludedTextTerms: [],
    names: [], excludedNames: [], tags: [], excludedTags: [],
    dims: null, fileTypes: [], excludedFileTypes: [], dateFilter: null,
  };
  const parts = raw.match(/(?:[^\s"]+|"[^"]*")+/g) || [];
  const textParts = [];
  for (const rawPart of parts) {
    if (rawPart === '-') continue;
    const excluded = rawPart.startsWith('-');
    const part = excluded ? rawPart.slice(1) : rawPart;
    const colon = part.indexOf(':');
    const filter = colon > 0 ? SEARCH_FILTER_BY_ALIAS.get(part.slice(0, colon).toLowerCase()) : null;
    const val = filter ? part.slice(colon + 1).replace(/^"|"$/g, '') : '';
    if (filter?.key === 'names') {
      if (val) (excluded ? result.excludedNames : result.names).push(val.toLowerCase());
    } else if (filter?.key === 'tags') {
      if (val) (excluded ? result.excludedTags : result.tags).push(val.toLowerCase());
    } else if (filter?.key === 'dims') {
      if (excluded) continue;
      const size = val.toLowerCase();
      if (DIM_PRESETS[size]) {
        result.dims = DIM_PRESETS[size];
      } else {
        const rangeMatch = size.match(/^(\d+)\s*-\s*(\d+)$/);
        if (rangeMatch) {
          result.dims = { min: parseInt(rangeMatch[1]), max: parseInt(rangeMatch[2]) };
        }
      }
    } else if (filter?.key === 'fileTypes') {
      const type = val.toLowerCase().replace(/^\./, '');
      if (type) (excluded ? result.excludedFileTypes : result.fileTypes).push('.' + type);
    } else if (filter?.key === 'dateFilter') {
      if (excluded) continue;
      const date = val.toLowerCase();
      if (date === 'recent' || date === 'today') {
        result.dateFilter = Date.now() - 24 * 60 * 60 * 1000;
      } else if (date === 'week') {
        result.dateFilter = Date.now() - 7 * 24 * 60 * 60 * 1000;
      } else if (date === 'month') {
        result.dateFilter = Date.now() - 30 * 24 * 60 * 60 * 1000;
      } else if (date.startsWith('>')) {
        const ts = Date.parse(date.slice(1));
        if (!isNaN(ts)) result.dateFilter = ts;
      }
    } else {
      const term = part.replace(/^"|"$/g, '').toLowerCase();
      if (!term) continue;
      if (excluded) result.excludedTextTerms.push(term);
      else {
        textParts.push(part);
        result.textTerms.push(term);
      }
    }
  }
  result.text = textParts.join(' ').trim();
  return result;
}

function showSearchHelp() {
  const rows = document.getElementById('search-help-rows');
  rows.replaceChildren();
  const helpRows = [
    { long: 'Words', short: '—', example: 'back card', description: 'All, any order' },
    { long: '"phrase"', short: '—', example: '"back card"', description: 'Exact path phrase' },
    {
      long: 'Exclude', short: '-', example: 'chest -mimic',
      description: `Words · phrases · ${SEARCH_FILTERS.filter(filter => ['names', 'tags', 'fileTypes'].includes(filter.key)).map(filter => `${filter.short}:`).join(' · ')}`,
    },
    ...SEARCH_FILTERS.map(filter => ({
      ...filter,
      description: filter.key === 'dims'
        ? `${Object.keys(DIM_PRESETS).join(' · ')} · 32-64`
        : filter.key === 'dateFilter'
          ? 'today · week · month · >YYYY-MM-DD'
          : filter.description,
    })),
  ];
  for (const row of helpRows) {
    const tr = document.createElement('tr');
    const isFilter = Boolean(row.key);
    for (const value of [isFilter ? `${row.long}:` : row.long, isFilter ? `${row.short}:` : row.short]) {
      const cell = document.createElement('td');
      cell.textContent = value;
      tr.appendChild(cell);
    }
    const exampleCell = document.createElement('td');
    const example = document.createElement('button');
    example.className = 'search-help-example';
    example.textContent = row.example;
    example.dataset.query = row.example;
    exampleCell.appendChild(example);
    tr.appendChild(exampleCell);
    const description = document.createElement('td');
    description.textContent = row.description;
    tr.appendChild(description);
    rows.appendChild(tr);
  }
  document.getElementById('search-help-modal').classList.remove('hidden');
}

function hideSearchHelp() {
  document.getElementById('search-help-modal').classList.add('hidden');
}

function applyFilters() {
  let images = getVisibleImages();

  // Tag filter (sidebar)
  if (state.untaggedFilter) {
    images = images.filter(img => !getTagsForImage(img).length);
  } else if (state.activeTags.size) {
    images = images.filter(img => {
      const tags = getTagsForImage(img);
      return [...state.activeTags].every(tag => tags.includes(tag));
    });
  }

  // Parse omni search
  const parsed = state.searchQuery ? parseSearchQuery(state.searchQuery) : null;

  // Search text filter (path matching)
  if (parsed && (parsed.textTerms.length || parsed.excludedTextTerms.length)) {
    images = images.filter(img => {
      const path = lowercaseIndex?.get(img) || img.toLowerCase();
      return parsed.textTerms.every(term => path.includes(term)) &&
        parsed.excludedTextTerms.every(term => !path.includes(term));
    });
  }

  if (parsed && (parsed.names.length || parsed.excludedNames.length)) {
    images = images.filter(img => {
      const name = lowercaseBasenameIndex?.get(img) ?? basename(img).toLowerCase();
      return parsed.names.every(term => name.includes(term)) &&
        parsed.excludedNames.every(term => !name.includes(term));
    });
  }

  // Tag prefix filter (t:)
  if (parsed && (parsed.tags.length || parsed.excludedTags.length)) {
    images = images.filter(img => {
      const imgTags = getLowercaseTagsForImage(img);
      return parsed.tags.every(t => imgTags.some(it => it.includes(t))) &&
        parsed.excludedTags.every(t => !imgTags.some(it => it.includes(t)));
    });
  }

  // File type prefix filter (f:)
  if (parsed && (parsed.fileTypes.length || parsed.excludedFileTypes.length)) {
    images = images.filter(img => {
      const lower = lowercaseIndex?.get(img) || img.toLowerCase();
      return (!parsed.fileTypes.length || parsed.fileTypes.some(ext => lower.endsWith(ext))) &&
        parsed.excludedFileTypes.every(ext => !lower.endsWith(ext));
    });
  }

  // Date prefix filter (d:)
  if (parsed?.dateFilter) {
    const threshold = parsed.dateFilter;
    images = images.filter(img => {
      const d = state.dimensions[img];
      return d?.modified && d.modified >= threshold;
    });
  }

  // Dimension filter: s: prefix overrides UI dim filter, otherwise use UI dim filter
  const effectiveDim = parsed?.dims || state.dimFilter;
  if (effectiveDim) {
    const { min, max } = effectiveDim;
    images = images.filter(img => {
      const d = state.dimensions[img];
      if (!d) return false;
      const maxDim = Math.max(d.width, d.height);
      return maxDim >= min && maxDim <= max;
    });
  }

  // Sort
  if (state.sortBy !== 'name' || state.sortDir !== 'asc') {
    const dir = state.sortDir === 'asc' ? 1 : -1;
    const dims = state.dimensions;
    images = [...images].sort((a, b) => {
      switch (state.sortBy) {
        case 'name':
          return dir * a.localeCompare(b);
        case 'path':
          return dir * compareImagePaths(a, b);
        case 'size': {
          const sa = dims[a]?.fileSize || 0;
          const sb = dims[b]?.fileSize || 0;
          return dir * (sa - sb);
        }
        case 'dimensions': {
          const da = dims[a] ? Math.max(dims[a].width, dims[a].height) : 0;
          const db = dims[b] ? Math.max(dims[b].width, dims[b].height) : 0;
          return dir * (da - db);
        }
        case 'modified': {
          const ma = dims[a]?.modified || 0;
          const mb = dims[b]?.modified || 0;
          return dir * (ma - mb);
        }
        default:
          return 0;
      }
    });
  }

  state.filteredImages = images;
}

function relativePath(img) {
  if (!state.baseDirectory) return img;
  const base = state.baseDirectory.replace(/\/+$/, '') || '/';
  const prefix = base === '/' ? '/' : base + '/';
  return img.startsWith(prefix) ? img.slice(prefix.length) : img;
}

// Keep path punctuation in LTR order inside labels that truncate from the left.
function setTruncatedPath(element, path) {
  const text = document.createElement('span');
  text.dir = 'ltr';
  text.className = 'truncated-path-text';
  text.textContent = path;
  element.replaceChildren(text);
}

function compareImagePaths(a, b) {
  return relativePath(a).localeCompare(relativePath(b), undefined, { sensitivity: 'base', numeric: true });
}

function getTagsForImage(img) {
  if (cachedImageTags.has(img)) return cachedImageTags.get(img);
  const config = activeConfig();
  if (!cachedAutoTagRules) {
    cachedAutoTagRules = (config.autoTagRules || []).map(rule => ({
      regex: globCompile(rule.pattern), tags: rule.tags,
    })).filter(rule => rule.regex && rule.tags.length);
  }
  const tags = new Set(config.tags[img] || []);
  const rel = relativePath(img);
  for (const rule of cachedAutoTagRules) {
    if (rule.regex.test(rel) || rule.regex.test(img)) {
      for (const tag of rule.tags) tags.add(tag);
    }
  }
  const result = [...tags];
  cachedImageTags.set(img, result);
  cachedLowercaseImageTags.set(img, result.map(tag => tag.toLowerCase()));
  return result;
}

function getLowercaseTagsForImage(img) {
  getTagsForImage(img);
  return cachedLowercaseImageTags.get(img);
}

function getTagSummary() {
  if (cachedTagSummary) return cachedTagSummary;
  const visible = getVisibleImages();
  const counts = new Map();
  let untagged = 0;
  // Resolve each image once, sharing the result with filtering and thumbnails.
  for (const img of visible) {
    const tags = getTagsForImage(img);
    if (!tags.length) untagged++;
    for (const tag of tags) counts.set(tag, (counts.get(tag) || 0) + 1);
  }
  cachedTagSummary = { counts, total: visible.length, untagged };
  return cachedTagSummary;
}

function getAllTags() {
  return getTagSummary().counts;
}

// Simple glob matching (supports *, **, ?) with compiled regex cache
const globCache = new Map();

function globCompile(pattern) {
  let re = globCache.get(pattern);
  if (re) return re;
  const regex = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '__GLOBSTAR__')
    .replace(/\*/g, '[^/]*')
    .replace(/__GLOBSTAR__/g, '.*')
    .replace(/\?/g, '[^/]');
  try {
    re = new RegExp('^' + regex + '$', 'i');
  } catch {
    re = null;
  }
  globCache.set(pattern, re);
  return re;
}

function globMatch(str, pattern) {
  const re = globCompile(pattern);
  return re ? re.test(str) : false;
}

// ===== UI Updates =====
function updateGrid() {
  applyFilters();
  if (grid) {
    grid.setItems(state.filteredImages);
  }
  updateSidebar();
  activateFilter();
  updateStatus();
}

function updateSidebar() {
  const summary = getTagSummary();
  // Search, dimensions and sorting do not change collection-wide tag counts.
  if (renderedTagSummary === summary) return;
  state.allTags = summary.counts;
  document.getElementById('count-all').textContent = summary.total;
  document.getElementById('count-untagged').textContent = summary.untagged;

  // Build custom tag list
  const container = document.getElementById('tag-list-custom');
  container.innerHTML = '';

  const sorted = [...state.allTags.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  for (const [tag, count] of sorted) {
    const item = document.createElement('div');
    item.className = 'tag-item' + (state.activeTags.has(tag) ? ' active' : '');
    item.dataset.filter = tag;
    item.innerHTML = `
      <span class="tag-color-dot" style="background: ${tagColor(tag)}"></span>
      <span class="tag-name">${escHtml(tag)}</span>
      <span class="tag-count">${count}</span>
    `;
    item.addEventListener('click', () => {
      toggleTagFilter(tag);
      activateFilter();
      updateGrid();
    });
    item.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      showTagContextMenu(e, tag, count);
    });
    container.appendChild(item);
  }
  renderedTagSummary = summary;
  activateFilter();
}

function showTagContextMenu(e, tag, count) {
  // Remove any existing context menu
  const old = document.getElementById('tag-context-menu');
  if (old) old.remove();

  const menu = document.createElement('div');
  menu.id = 'tag-context-menu';
  menu.className = 'context-menu';
  menu.innerHTML = `<div class="context-menu-item danger">Remove "${escHtml(tag)}" from all (${count})</div>`;
  menu.style.left = e.clientX + 'px';
  menu.style.top = e.clientY + 'px';
  document.body.appendChild(menu);

  menu.querySelector('.context-menu-item').addEventListener('click', () => {
    menu.remove();
    if (confirm(`Remove tag "${tag}" from all ${count} image${count === 1 ? '' : 's'}?\n\nThis cannot be undone.`)) {
      for (const path of Object.keys(activeConfig().tags)) {
        const tags = activeConfig().tags[path];
        const idx = tags.indexOf(tag);
        if (idx >= 0) {
          tags.splice(idx, 1);
          if (tags.length === 0) delete activeConfig().tags[path];
        }
      }
      // Also remove from auto-tag rules
      for (const rule of activeConfig().autoTagRules) {
        rule.tags = rule.tags.filter(t => t !== tag);
      }
      activeConfig().autoTagRules = activeConfig().autoTagRules.filter(r => r.tags.length > 0);
      invalidateTagCache();
      scheduleSave();
      state.activeTags.delete(tag);
      updateGrid();
      updateDetailTags();
    }
  });

  // Close on click elsewhere
  const close = (ev) => {
    if (!menu.contains(ev.target)) { menu.remove(); document.removeEventListener('mousedown', close); }
  };
  setTimeout(() => document.addEventListener('mousedown', close), 0);
}

function activateFilter() {
  document.querySelectorAll('.tag-item').forEach(el => {
    const filter = el.dataset.filter;
    el.classList.toggle('active', filter === 'all'
      ? !state.untaggedFilter && state.activeTags.size === 0
      : filter === 'untagged' ? state.untaggedFilter : state.activeTags.has(filter));
  });
  renderActiveTagFilters();
}

function toggleTagFilter(tag) {
  state.untaggedFilter = false;
  if (state.activeTags.has(tag)) state.activeTags.delete(tag);
  else state.activeTags.add(tag);
}

function selectSidebarFilter(filter) {
  if (filter === 'all') {
    state.activeTags.clear();
    state.untaggedFilter = false;
  } else if (filter === 'untagged') {
    state.activeTags.clear();
    state.untaggedFilter = !state.untaggedFilter;
  }
}

function renderActiveTagFilters() {
  const bar = document.getElementById('active-tag-filters');
  if (!bar) return;
  bar.replaceChildren();
  bar.classList.toggle('hidden', !state.activeTags.size && !state.untaggedFilter);
  const filters = state.untaggedFilter ? ['untagged'] : [...state.activeTags];
  for (const tag of filters) {
    const chip = document.createElement('span');
    chip.className = 'active-tag-chip';
    chip.style.background = tag === 'untagged' ? 'var(--card)' : tagBg(tag);
    chip.style.color = tag === 'untagged' ? 'var(--text)' : tagColor(tag);
    const name = document.createElement('button');
    name.className = 'active-tag-name';
    name.textContent = tag === 'untagged' ? 'Untagged' : tag;
    name.title = tag === 'untagged' ? 'Show Untagged in the sidebar' : `Show ${tag} in the sidebar`;
    name.addEventListener('click', () => {
      const item = [...document.querySelectorAll('.tag-item')].find(el => el.dataset.filter === tag);
      item?.scrollIntoView({ block: 'nearest' });
    });
    const remove = document.createElement('button');
    remove.className = 'active-tag-remove';
    remove.textContent = '×';
    remove.setAttribute('aria-label', `Remove ${name.textContent} filter`);
    remove.addEventListener('click', () => {
      if (tag === 'untagged') state.untaggedFilter = false;
      else state.activeTags.delete(tag);
      updateGrid();
    });
    chip.append(name, remove);
    bar.appendChild(chip);
  }
  if (filters.length) {
    const clear = document.createElement('button');
    clear.className = 'active-tags-clear';
    clear.textContent = 'Clear all';
    clear.addEventListener('click', () => {
      selectSidebarFilter('all');
      updateGrid();
    });
    bar.appendChild(clear);
  }
}

function updateStatus() {
  const el = document.getElementById('grid-status');
  if (!state.baseDirectory) {
    el.textContent = '';
    return;
  }
  const filtered = state.filteredImages.length;
  const total = state.allImages.length;
  el.textContent = filtered === total
    ? `${total.toLocaleString()} images`
    : `${filtered.toLocaleString()} of ${total.toLocaleString()} images`;
}

// ===== Selection =====
function handleCellClick(imagePath, index, event) {
  const isMeta = event.metaKey || event.ctrlKey;
  const isShift = event.shiftKey;

  if (isShift && state.lastClickedIndex >= 0) {
    // Range select: select everything between lastClickedIndex and index
    const from = Math.min(state.lastClickedIndex, index);
    const to = Math.max(state.lastClickedIndex, index);
    if (!isMeta) state.selectedImages.clear();
    for (let i = from; i <= to; i++) {
      state.selectedImages.add(state.filteredImages[i]);
    }
  } else if (isMeta) {
    // Toggle this image in the selection
    if (state.selectedImages.has(imagePath)) {
      state.selectedImages.delete(imagePath);
    } else {
      state.selectedImages.add(imagePath);
    }
    state.lastClickedIndex = index;
  } else {
    // Normal click: toggle if already the only selection, otherwise select only this
    if (state.selectedImages.size === 1 && state.selectedImages.has(imagePath)) {
      state.selectedImages.clear();
      state.lastClickedIndex = -1;
    } else {
      state.selectedImages.clear();
      state.selectedImages.add(imagePath);
      state.lastClickedIndex = index;
    }
  }

  keyNavCursor = state.lastClickedIndex;
  syncSelectionClasses();
  updateDetailPanel();
}

function syncSelectionClasses() {
  // Just toggle CSS classes — don't replace DOM elements
  if (!grid) return;
  for (const [idx, el] of grid.renderedCells) {
    const imagePath = grid.items[idx];
    el.classList.toggle('selected', state.selectedImages.has(imagePath));
  }
}

// Desktop-only external editor controls.
let externalEditorRequest = 0;
async function refreshExternalEditor() {
  if (!window.api.getExternalEditor) return;
  const request = ++externalEditorRequest;
  try {
    const editor = await window.api.getExternalEditor(state.metadata?.externalEditor || null);
    if (request !== externalEditorRequest) return;
    const button = document.getElementById('carousel-open-external');
    const label = editor.name ? `Open in ${editor.name}` : 'Open externally';
    document.getElementById('carousel-open-external-label').textContent = editor.name ? label : 'Open Externally';
    button.title = editor.path || 'Open with the system default app';
    const detailButton = document.getElementById('btn-open-external');
    detailButton.setAttribute('aria-label', label);
    detailButton.title = editor.path ? `${label} — ${editor.path}` : label;
    const choice = document.getElementById('settings-external-editor-choice');
    choice.textContent = `${state.metadata?.externalEditor ? '' : 'Auto: '}${editor.name || 'System default'}${editor.source === 'running' && editor.path.includes('/Steam/') ? ' (Steam)' : ''}`;
    choice.title = editor.path || 'System default app';
  } catch (error) {
    if (request === externalEditorRequest) {
      showExternalEditorError(error.message || 'Could not find external editor');
    }
  }
}

async function openInExternalEditor(filePath) {
  if (!filePath || !window.api.openInExternalEditor) return;
  try {
    const result = await window.api.openInExternalEditor(filePath, state.metadata?.externalEditor || null);
    if (!result.ok) showExternalEditorError(result.error);
    else refreshExternalEditor();
  } catch (error) {
    showExternalEditorError(error.message || 'Could not open image');
  }
}

function showExternalEditorError(message) {
  const toast = document.getElementById('external-editor-toast');
  toast.textContent = `Could not open image: ${message}`;
  toast.classList.remove('hidden');
  clearTimeout(showExternalEditorError.timer);
  showExternalEditorError.timer = setTimeout(() => toast.classList.add('hidden'), 4000);
}

// ===== Detail Panel =====
function updateDetailPanel() {
  const content = document.getElementById('detail-content');
  const empty = document.getElementById('detail-empty');
  const inspectBtn = document.getElementById('btn-inspect');
  const inspectBadge = document.getElementById('inspect-badge');
  const inspectHint = document.getElementById('inspect-hint');
  const count = state.selectedImages.size;

  inspectBtn.disabled = count === 0;
  inspectBadge.textContent = count > 0 ? count : '';
  inspectBadge.style.display = count > 0 ? '' : 'none';
  inspectHint.style.visibility = count === 0 ? 'visible' : 'hidden';

  const externalButton = document.getElementById('btn-open-external');
  const showExternalButton = count === 1 && window.api.openInExternalEditor;
  externalButton.style.display = showExternalButton ? '' : 'none';
  if (showExternalButton) refreshExternalEditor();

  if (count === 0) {
    content.classList.add('hidden');
    empty.classList.remove('hidden');
    return;
  }

  content.classList.remove('hidden');
  empty.classList.add('hidden');

  const imageWrapper = document.getElementById('detail-image-wrapper');
  const img = document.getElementById('detail-image');
  const filenameEl = document.getElementById('detail-filename');
  const pathEl = document.getElementById('detail-path');
  const metaEl = document.getElementById('detail-meta');
  const excludeBtn = document.getElementById('btn-exclude');
  const copyBtn = document.getElementById('btn-copy-name');
  const copyPathBtn = document.getElementById('btn-copy-path');

  const revealBtn = document.getElementById('btn-reveal');

  if (count === 1) {
    // Single selection: show full detail with preview
    const imagePath = [...state.selectedImages][0];
    trackRecentImage(imagePath);
    imageWrapper.style.display = '';
    copyBtn.style.display = '';
    copyPathBtn.style.display = '';
    revealBtn.style.display = window.api.showItemInFolder ? '' : 'none';
    img.src = toFileUrl(imagePath);

    filenameEl.textContent = basename(imagePath);
    pathEl.textContent = imagePath;
    excludeBtn.textContent = 'Exclude This Image';

    metaEl.textContent = '';
    window.api.getImageInfo(imagePath).then(info => {
      if (info) {
        const sizeKb = (info.size / 1024).toFixed(1);
        const dimText = img.naturalWidth ? `${img.naturalWidth} x ${img.naturalHeight} px | ` : '';
        metaEl.textContent = `${dimText}${sizeKb} KB`;
      }
    });

    img.addEventListener('load', function onLoad() {
      img.removeEventListener('load', onLoad);
      const existing = metaEl.textContent;
      if (existing && !existing.includes(' x ')) {
        metaEl.textContent = `${img.naturalWidth} x ${img.naturalHeight} px | ${existing}`;
      } else if (!existing) {
        metaEl.textContent = `${img.naturalWidth} x ${img.naturalHeight} px`;
      }
    });
  } else {
    // Multi selection: hide preview, show count
    imageWrapper.style.display = 'none';
    copyBtn.style.display = 'none';
    copyPathBtn.style.display = 'none';
    revealBtn.style.display = 'none';
    filenameEl.textContent = `${count} images selected`;
    pathEl.textContent = 'Tags applied will affect all selected images';
    metaEl.textContent = '';
    excludeBtn.textContent = `Exclude ${count} Images`;
  }

  updateDetailTags();
}

function hideDetail() {
  state.selectedImages.clear();
  state.lastClickedIndex = -1;
  document.getElementById('detail-content').classList.add('hidden');
  document.getElementById('detail-empty').classList.remove('hidden');
  syncSelectionClasses();
}

function updateDetailTags() {
  const selected = [...state.selectedImages];
  if (selected.length === 0) return;
  const container = document.getElementById('detail-tags');
  container.innerHTML = '';

  if (selected.length === 1) {
    // Single image: show all tags, allow removal of manual ones
    const imagePath = selected[0];
    const tags = getTagsForImage(imagePath);
    const manualTags = activeConfig().tags[imagePath] || [];

    for (const tag of tags) {
      const chip = document.createElement('span');
      chip.className = 'tag-chip';
      chip.style.background = tagBg(tag);
      chip.style.color = tagColor(tag);
      const isManual = manualTags.includes(tag);
      chip.innerHTML = `${escHtml(tag)}${isManual ? '<span class="remove-tag">&times;</span>' : ''}`;
      if (isManual) {
        chip.querySelector('.remove-tag').addEventListener('click', (e) => {
          e.stopPropagation();
          removeTagFromImages([imagePath], tag);
        });
      }
      container.appendChild(chip);
    }
  } else {
    // Multi image: show tags common to ALL selected, plus tags on SOME
    const tagCounts = new Map(); // tag -> how many selected images have it
    for (const img of selected) {
      for (const tag of getTagsForImage(img)) {
        tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
      }
    }

    const sorted = [...tagCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    for (const [tag, count] of sorted) {
      const chip = document.createElement('span');
      chip.className = 'tag-chip';
      chip.style.background = tagBg(tag);
      chip.style.color = tagColor(tag);
      const label = count === selected.length ? tag : `${tag} (${count}/${selected.length})`;
      chip.innerHTML = `${escHtml(label)}<span class="remove-tag">&times;</span>`;
      chip.querySelector('.remove-tag').addEventListener('click', (e) => {
        e.stopPropagation();
        if (confirm(`Remove tag "${tag}" from ${selected.length} image${selected.length === 1 ? '' : 's'}?`)) {
          removeTagFromImages(selected, tag);
        }
      });
      container.appendChild(chip);
    }
  }
}

function addTagToImages(imagePaths, tag) {
  tag = tag.trim().toLowerCase();
  if (!tag) return;
  for (const p of imagePaths) {
    if (!activeConfig().tags[p]) activeConfig().tags[p] = [];
    if (!activeConfig().tags[p].includes(tag)) {
      activeConfig().tags[p].push(tag);
    }
  }
  invalidateTagCache(imagePaths);
  scheduleSave();
  updateDetailTags();
  updateSidebar();
  for (const p of imagePaths) refreshImageInGrid(p);
}

function removeTagFromImages(imagePaths, tag) {
  for (const p of imagePaths) {
    if (!activeConfig().tags[p]) continue;
    activeConfig().tags[p] = activeConfig().tags[p].filter(t => t !== tag);
    if (activeConfig().tags[p].length === 0) delete activeConfig().tags[p];
  }
  invalidateTagCache(imagePaths);
  scheduleSave();
  updateDetailTags();
  updateSidebar();
  for (const p of imagePaths) refreshImageInGrid(p);
}

function refreshImageInGrid(imagePath) {
  const idx = state.filteredImages.indexOf(imagePath);
  if (idx >= 0 && grid) {
    grid.refreshCell(idx);
  }
}

// ===== Tag Autocomplete =====
function setupTagAutocomplete() {
  const input = document.getElementById('detail-tag-input');
  const dropdown = document.getElementById('tag-autocomplete');
  let selectedIdx = -1;

  input.addEventListener('input', () => {
    const val = input.value.trim().toLowerCase();
    if (!val) { dropdown.classList.add('hidden'); return; }

    const allTagNames = [...state.allTags.keys()];
    const matches = allTagNames.filter(t => t.includes(val) && t !== val).slice(0, 8);

    if (matches.length === 0) { dropdown.classList.add('hidden'); return; }

    dropdown.innerHTML = '';
    selectedIdx = -1;
    for (const m of matches) {
      const item = document.createElement('div');
      item.className = 'autocomplete-item';
      item.textContent = m;
      item.addEventListener('mousedown', (e) => {
        e.preventDefault();
        addTagToImages([...state.selectedImages], m);
        input.value = '';
        dropdown.classList.add('hidden');
      });
      dropdown.appendChild(item);
    }
    dropdown.classList.remove('hidden');
  });

  input.addEventListener('keydown', (e) => {
    const items = dropdown.querySelectorAll('.autocomplete-item');
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      selectedIdx = Math.min(selectedIdx + 1, items.length - 1);
      items.forEach((it, i) => it.classList.toggle('selected', i === selectedIdx));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      selectedIdx = Math.max(selectedIdx - 1, 0);
      items.forEach((it, i) => it.classList.toggle('selected', i === selectedIdx));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const targets = [...state.selectedImages];
      if (selectedIdx >= 0 && items[selectedIdx]) {
        addTagToImages(targets, items[selectedIdx].textContent);
      } else {
        addTagToImages(targets, input.value);
      }
      input.value = '';
      dropdown.classList.add('hidden');
    } else if (e.key === 'Escape') {
      dropdown.classList.add('hidden');
    }
  });

  input.addEventListener('blur', () => {
    setTimeout(() => dropdown.classList.add('hidden'), 150);
  });
}

// ===== Rules Modal =====
function showRulesModal() {
  const modal = document.getElementById('rules-modal');
  modal.classList.remove('hidden');
  renderRulesModal();
}

function hideRulesModal() {
  document.getElementById('rules-modal').classList.add('hidden');
}

function getMatchingFiles(pattern) {
  if (!pattern) return [];
  return state.allImages.filter(img => {
    const rel = relativePath(img);
    return globMatch(rel, pattern) || globMatch(img, pattern);
  });
}

function buildMatchPreview(container, inputEl) {
  const preview = document.createElement('div');
  preview.className = 'rule-match-preview';
  preview.innerHTML = '<span class="match-count"></span>';
  container.appendChild(preview);

  const countEl = preview.querySelector('.match-count');
  let showBtn = null;
  let fileListEl = null;
  let fileListOpen = false;
  let debounceTimer = null;

  function getCurrentMatches() {
    const pattern = inputEl.value.trim();
    return pattern ? getMatchingFiles(pattern) : [];
  }

  function renderFileList(matches) {
    if (!fileListEl) {
      fileListEl = document.createElement('div');
      fileListEl.className = 'rule-file-list';
      preview.appendChild(fileListEl);
    }
    const display = matches.slice(0, 200);
    fileListEl.innerHTML = display.map(f => {
      const rel = relativePath(f);
      return `<div class="rule-file-item" title="${escAttr(rel)}"><span class="truncated-path-text" dir="ltr">${escHtml(rel)}</span></div>`;
    }).join('')
      + (matches.length > 200 ? `<div class="rule-file-item muted">...and ${(matches.length - 200).toLocaleString()} more</div>` : '');
  }

  function update() {
    const pattern = inputEl.value.trim();
    const matches = getCurrentMatches();

    if (!pattern) {
      countEl.textContent = '';
      if (showBtn) { showBtn.remove(); showBtn = null; }
      if (fileListEl) { fileListEl.remove(); fileListEl = null; }
      fileListOpen = false;
      return;
    }

    countEl.textContent = `Matches ${matches.length.toLocaleString()} file${matches.length === 1 ? '' : 's'}`;

    if (matches.length > 0 && !showBtn) {
      showBtn = document.createElement('button');
      showBtn.className = 'btn-show-files';
      showBtn.textContent = 'Show files';
      showBtn.addEventListener('click', () => {
        fileListOpen = !fileListOpen;
        if (fileListOpen) {
          renderFileList(getCurrentMatches());
          showBtn.textContent = 'Hide files';
        } else {
          if (fileListEl) { fileListEl.remove(); fileListEl = null; }
          showBtn.textContent = 'Show files';
        }
      });
      preview.appendChild(showBtn);
    } else if (matches.length === 0 && showBtn) {
      showBtn.remove(); showBtn = null;
      if (fileListEl) { fileListEl.remove(); fileListEl = null; }
      fileListOpen = false;
    }

    // Refresh open file list with current matches
    if (fileListOpen) {
      renderFileList(matches);
    }
  }

  inputEl.addEventListener('input', () => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(update, 300);
  });

  update();
}

function renderRulesModal() {
  // Auto-tag rules
  const rulesList = document.getElementById('rules-list');
  rulesList.innerHTML = '';
  for (let i = 0; i < activeConfig().autoTagRules.length; i++) {
    const rule = activeConfig().autoTagRules[i];
    const block = document.createElement('div');
    block.className = 'rule-block';
    block.innerHTML = `
      <div class="rule-row">
        <span class="rule-label">Glob:</span>
        <input type="text" class="rule-pattern" value="${escAttr(rule.pattern)}" placeholder="**/Tileset/**" />
        <span class="rule-label">Tags:</span>
        <input type="text" class="rule-tags" value="${escAttr(rule.tags.join(', '))}" placeholder="tileset, terrain" />
        <button class="rule-delete" data-idx="${i}">&times;</button>
      </div>
    `;
    rulesList.appendChild(block);
    buildMatchPreview(block, block.querySelector('.rule-pattern'));
  }

  rulesList.querySelectorAll('.rule-delete').forEach(btn => {
    btn.addEventListener('click', () => {
      collectRulesFromModal();
      const idx = parseInt(btn.dataset.idx);
      activeConfig().autoTagRules.splice(idx, 1);
      renderRulesModal();
    });
  });

  // Exclude patterns
  const excludeList = document.getElementById('exclude-list');
  excludeList.innerHTML = '';
  for (let i = 0; i < (activeConfig().excludePatterns || []).length; i++) {
    const pat = activeConfig().excludePatterns[i];
    const block = document.createElement('div');
    block.className = 'rule-block';
    block.innerHTML = `
      <div class="rule-row">
        <span class="rule-label">Glob:</span>
        <input type="text" class="exclude-pattern" value="${escAttr(pat)}" placeholder="**/_GIF/**" />
        <button class="rule-delete" data-eidx="${i}">&times;</button>
      </div>
    `;
    excludeList.appendChild(block);
    buildMatchPreview(block, block.querySelector('.exclude-pattern'));
  }

  excludeList.querySelectorAll('.rule-delete').forEach(btn => {
    btn.addEventListener('click', () => {
      collectRulesFromModal();
      const idx = parseInt(btn.dataset.eidx);
      activeConfig().excludePatterns.splice(idx, 1);
      renderRulesModal();
    });
  });
}

function collectRulesFromModal() {
  // Collect auto-tag rules
  const ruleRows = document.querySelectorAll('#rules-list .rule-row');
  activeConfig().autoTagRules = [];
  ruleRows.forEach(row => {
    const pattern = row.querySelector('.rule-pattern').value.trim();
    const tagsStr = row.querySelector('.rule-tags').value.trim();
    if (pattern && tagsStr) {
      const tags = tagsStr.split(',').map(t => t.trim().toLowerCase()).filter(Boolean);
      if (tags.length) {
        activeConfig().autoTagRules.push({ pattern, tags });
      }
    }
  });

  // Collect exclude patterns
  const excludeRows = document.querySelectorAll('#exclude-list .rule-row');
  activeConfig().excludePatterns = [];
  excludeRows.forEach(row => {
    const pattern = row.querySelector('.exclude-pattern').value.trim();
    if (pattern) {
      activeConfig().excludePatterns.push(pattern);
    }
  });
  invalidateVisibleCache();
}

// ===== Persistence =====
function scheduleSave() {
  clearTimeout(saveTimeout);
  saveTimeout = setTimeout(() => {
    window.api.saveMetadata(state.metadata);
  }, 500);
}

// ===== Gallery Sprite Hover Preview =====
const SPRITE_HOVER_DELAY = 450;
const SPRITE_DETECTION_MAX_PIXELS = 4 * 1024 * 1024;
const SPRITE_DETECTION_CACHE_SIZE = 128;
let galleryHoverPreview = null;

function validSpriteLayout(width, height, config) {
  if (!config || !Number.isInteger(config.cols) || !Number.isInteger(config.rows)) return null;
  const { cols, rows } = config;
  if (cols < 1 || rows < 1 || width % cols || height % rows || cols > width || rows > height) return null;
  return { cols, rows, frameWidth: width / cols, frameHeight: height / rows };
}

// Require repeated occupied slots separated by transparency. Dimensions alone
// cannot distinguish a sprite sheet from an ordinary rectangular image.
function detectSpriteAxis(occupied) {
  const length = occupied.length;
  for (let size = 8; size <= Math.min(512, length / 2); size++) {
    if (length % size) continue;
    const count = length / size;
    if (count > 64) continue;
    let filled = 0;
    let separated = true;
    for (let slot = 0; slot < count; slot++) {
      const start = slot * size;
      if (start && occupied[start - 1] && occupied[start]) { separated = false; break; }
      let first = -1;
      let last = -1;
      for (let offset = 0; offset < size; offset++) {
        if (occupied[start + offset]) {
          if (first < 0) first = offset;
          last = offset;
        }
      }
      if (first >= 0) {
        // A nearly empty sliver is weak evidence for a complete frame.
        if (last - first + 1 < Math.max(2, size * 0.08)) { separated = false; break; }
        filled++;
      }
    }
    if (separated && filled >= Math.max(2, Math.ceil(count * 0.75))) return size;
  }
  return length;
}

function detectSpriteLayout(width, height, imagePath, readPixels) {
  const name = basename(imagePath).toLowerCase();
  // Animated image formats already play natively; never slice their first frame.
  if (/\.(gif|webp)$/i.test(name)) return null;
  const words = basename(imagePath).replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  const animationHint = /(?:^|[^a-z])(?:anim(?:ation|ations|ated)?|walk(?:ing)?|idle|run(?:ning)?|attack(?:ing)?|cast(?:ing)?|jump(?:ing)?|death|die|dying|hurt|hit|slash|thrust|shoot(?:ing)?|swing|sleep(?:ing)?)(?:$|[^a-z])/.test(words);
  if (!animationHint && /tiles?|terrain|icons?|font|palette|atlas|mockup|portrait/.test(name)) return null;

  // Explicit frame dimensions in the filename are stronger than pixel inference.
  for (const match of name.matchAll(/(?:^|[^\d])(\d{1,4})\s*[x×]\s*(\d{1,4})(?!\d)/g)) {
    const frameWidth = Number(match[1]);
    const frameHeight = Number(match[2]);
    if (!frameWidth || !frameHeight) continue;
    const layout = validSpriteLayout(width, height, { cols: width / frameWidth, rows: height / frameHeight });
    if (layout && layout.cols * layout.rows > 1) return { ...layout, source: 'Filename' };
  }

  if (width * height <= SPRITE_DETECTION_MAX_PIXELS) {
    const pixels = readPixels();
    const occupiedX = new Uint8Array(width);
    const occupiedY = new Uint8Array(height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (pixels[(y * width + x) * 4 + 3] > 8) {
          occupiedX[x] = 1;
          occupiedY[y] = 1;
        }
      }
    }
    const frameWidth = detectSpriteAxis(occupiedX);
    const frameHeight = detectSpriteAxis(occupiedY);
    const layout = validSpriteLayout(width, height, { cols: width / frameWidth, rows: height / frameHeight });
    if (layout && layout.cols * layout.rows > 1 && layout.cols * layout.rows <= 256) {
      // Reject sparse atlases: projections can look regular even when most
      // actual cells are empty. Keep blank trailing frames in playback.
      const filled = new Uint8Array(layout.cols * layout.rows);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          if (pixels[(y * width + x) * 4 + 3] > 8) {
            filled[Math.floor(y / frameHeight) * layout.cols + Math.floor(x / frameWidth)] = 1;
          }
        }
      }
      if (filled.reduce((sum, value) => sum + value, 0) >= Math.ceil(filled.length * 0.75)) {
        return { ...layout, source: 'Detected' };
      }
    }
  }

  // An animation-named strip can have opaque frames and no transparent gutters.
  if (animationHint && width !== height) {
    const size = Math.min(width, height);
    const count = Math.max(width, height) / size;
    if (size >= 8 && size <= 512 && Number.isInteger(count) && count <= 64) {
      return { ...validSpriteLayout(width, height, { cols: width / size, rows: height / size }), source: 'Detected' };
    }
  }
  return null;
}

function spriteFrameRect(layout, frame) {
  return [(frame % layout.cols) * layout.frameWidth,
    Math.floor(frame / layout.cols) * layout.frameHeight, layout.frameWidth, layout.frameHeight];
}

function setupGalleryHoverPreview() {
  const container = document.getElementById('grid-container');
  const tip = document.createElement('div');
  tip.id = 'sprite-hover-preview';
  tip.className = 'sprite-hover-preview hidden';
  tip.setAttribute('role', 'tooltip');
  tip.innerHTML = '<div class="sprite-hover-stage bg-checker"><canvas></canvas><img alt="" /></div>' +
    '<div class="sprite-hover-name"></div><div class="sprite-hover-info"></div><div class="sprite-hover-hint"></div>';
  document.body.appendChild(tip);
  const canvas = tip.querySelector('canvas');
  const nativeImage = tip.querySelector('img');
  const nameEl = tip.querySelector('.sprite-hover-name');
  const infoEl = tip.querySelector('.sprite-hover-info');
  const hintEl = tip.querySelector('.sprite-hover-hint');
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const cache = new Map();
  let active = null;
  let dismissedCell = null;
  let delayTimer = null;
  let animationTimer = null;

  function hide() {
    clearTimeout(delayTimer);
    clearTimeout(animationTimer);
    delayTimer = animationTimer = null;
    active = null; // Also invalidates an outstanding image.decode().
    tip.classList.add('hidden');
    nativeImage.removeAttribute('src');
    canvas.width = canvas.height = 0;
  }

  function dismiss(event) {
    if (tip.contains(event.target)) return;
    // A click must stay dismissed despite small pointer movements over the
    // same cell. Leaving that cell permits a fresh hover preview.
    dismissedCell = event.target.closest('.grid-cell') || active?.cell || dismissedCell;
    hide();
  }

  function position(cell) {
    const rect = cell.getBoundingClientRect();
    const margin = 12;
    let left = rect.right + margin;
    if (left + tip.offsetWidth > window.innerWidth - margin) left = rect.left - tip.offsetWidth - margin;
    tip.style.left = Math.max(margin, Math.min(left, window.innerWidth - tip.offsetWidth - margin)) + 'px';
    tip.style.top = Math.max(margin, Math.min(rect.top, window.innerHeight - tip.offsetHeight - margin)) + 'px';
  }

  async function show(request) {
    const { cell, path } = request;
    const img = cell.querySelector('.cell-image-wrapper img');
    try {
      if (!img) return;
      await img.decode();
      if (active !== request || !cell.isConnected || document.hidden) return;
      if (document.querySelector('.modal:not(.hidden), .carousel:not(.hidden), .composer:not(.hidden), #quick-open:not(.hidden), #scan-overlay:not(.hidden)')) {
        hide();
        return;
      }
      const width = img.naturalWidth;
      const height = img.naturalHeight;
      const saved = getSpriteConfig(path);
      let layout = validSpriteLayout(width, height, saved);
      if (layout) layout.source = 'Saved grid';
      // A saved 1x1 grid is an explicit static-image override.
      if (!saved) {
        const key = JSON.stringify([path, img.currentSrc || img.src, width, height]);
        if (!cache.has(key)) {
          let detected = null;
          try {
            detected = detectSpriteLayout(width, height, path, () => {
              const scratch = document.createElement('canvas');
              scratch.width = width;
              scratch.height = height;
              const ctx = scratch.getContext('2d', { willReadFrequently: true });
              ctx.drawImage(img, 0, 0);
              return ctx.getImageData(0, 0, width, height).data;
            });
          } catch { /* Unsupported pixel reads fall back to an intact image. */ }
          if (cache.size >= SPRITE_DETECTION_CACHE_SIZE) cache.delete(cache.keys().next().value);
          cache.set(key, detected);
        }
        layout = cache.get(key);
      }
      const animated = layout && layout.cols * layout.rows > 1;
      const frameWidth = animated ? layout.frameWidth : width;
      const frameHeight = animated ? layout.frameHeight : height;
      const fit = Math.min(224 / frameWidth, 192 / frameHeight);
      const scale = fit >= 1 ? Math.min(8, Math.floor(fit)) : fit;
      const displayWidth = Math.max(1, Math.round(frameWidth * scale));
      const displayHeight = Math.max(1, Math.round(frameHeight * scale));
      nameEl.textContent = basename(path);
      hintEl.textContent = animated ? `${layout.source} · ${layout.cols} columns × ${layout.rows} rows` :
        'Double-click → Frames to set the grid';
      const nativePlayback = !saved && /\.(gif|webp)$/i.test(path) && !reducedMotion.matches;
      canvas.hidden = nativePlayback;
      nativeImage.hidden = !nativePlayback;
      const surface = nativePlayback ? nativeImage : canvas;
      surface.style.width = displayWidth + 'px';
      surface.style.height = displayHeight + 'px';
      if (nativePlayback) {
        nativeImage.src = img.currentSrc || img.src;
        infoEl.textContent = `${width} × ${height} px · Original image`;
        hintEl.textContent = 'Double-click to inspect';
      } else {
        canvas.width = displayWidth;
        canvas.height = displayHeight;
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingEnabled = false;
        const total = animated ? layout.cols * layout.rows : 1;
        const configuredTime = Number(state.metadata?.defaultFrameTime) || 200;
        const frameTime = Math.max(16, Math.min(2000, configuredTime));
        let frame = 0;
        function draw() {
          if (active !== request || !cell.isConnected || document.hidden) { hide(); return; }
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          const rect = animated ? spriteFrameRect(layout, frame) : [0, 0, width, height];
          ctx.drawImage(img, ...rect, 0, 0, canvas.width, canvas.height);
          infoEl.textContent = animated ?
            `Frame ${frame + 1} / ${total} · ${frameWidth} × ${frameHeight} px${reducedMotion.matches ? ' · Paused' : ''}` :
            `${width} × ${height} px · Static preview`;
          frame = (frame + 1) % total;
          if (animated && !reducedMotion.matches) animationTimer = setTimeout(draw, frameTime);
        }
        draw();
      }
      tip.classList.remove('hidden');
      position(cell);
    } catch {
      if (active === request) hide();
    }
  }

  function hover(event) {
    if (event.pointerType === 'touch' || event.buttons || document.hidden) return;
    if (event.target.closest('.cell-tag-dot')) { hide(); return; }
    const cell = event.target.closest('.grid-cell');
    if (dismissedCell && dismissedCell !== cell) dismissedCell = null;
    if (!cell || cell === dismissedCell || active?.cell === cell) return;
    hide();
    const request = { cell, path: cell.dataset.imagePath };
    active = request;
    delayTimer = setTimeout(() => show(request), SPRITE_HOVER_DELAY);
  }
  container.addEventListener('pointerover', hover);
  container.addEventListener('pointermove', hover);
  container.addEventListener('pointerout', event => {
    if (dismissedCell && !dismissedCell.contains(event.relatedTarget)) dismissedCell = null;
    if (active && !active.cell.contains(event.relatedTarget)) hide();
  });
  document.addEventListener('scroll', hide, true);
  document.addEventListener('pointerdown', dismiss, true);
  document.addEventListener('click', dismiss, true);
  document.addEventListener('keydown', hide, true);
  document.addEventListener('visibilitychange', hide);
  window.addEventListener('blur', hide);
  window.addEventListener('resize', hide);
  reducedMotion.addEventListener('change', hide);
  return { hide, clearCache: () => { hide(); cache.clear(); } };
}

// ===== Fast Tooltips (400ms) =====
function setupFastTooltips() {
  const tip = document.getElementById('custom-tooltip');
  let timer = null;
  let activeEl = null;

  document.addEventListener('mouseover', (e) => {
    if (e.target.closest('.cell-filename')) return;
    const el = e.target.closest('[title]');
    if (!el || el === activeEl) return;
    clearTimeout(timer);
    tip.classList.remove('visible');
    activeEl = el;
    // Steal the title to prevent native tooltip
    const text = el.getAttribute('title');
    if (!text) return;
    el.dataset.tip = text;
    el.removeAttribute('title');
    timer = setTimeout(() => {
      tip.textContent = text;
      const rect = el.getBoundingClientRect();
      const centeredLeft = rect.left + (rect.width - tip.offsetWidth) / 2;
      tip.style.left = Math.max(8, Math.min(centeredLeft, window.innerWidth - tip.offsetWidth - 8)) + 'px';
      tip.style.top = rect.bottom + 6 + 'px';
      tip.classList.add('visible');
    }, 400);
  });

  document.addEventListener('mouseout', (e) => {
    const el = e.target.closest('[data-tip]');
    if (!el) return;
    clearTimeout(timer);
    tip.classList.remove('visible');
    // Restore title for accessibility
    if (!el.hasAttribute('title')) el.setAttribute('title', el.dataset.tip);
    delete el.dataset.tip;
    activeEl = null;
  });
}

// ===== Quick-Open (Cmd+P) =====
function fuzzyMatch(query, str) {
  const q = query.toLowerCase();
  const s = str.toLowerCase();
  let qi = 0;
  let score = 0;
  let lastMatchIdx = -1;
  for (let si = 0; si < s.length && qi < q.length; si++) {
    if (s[si] === q[qi]) {
      score += (si === lastMatchIdx + 1) ? 2 : 1; // bonus for consecutive
      lastMatchIdx = si;
      qi++;
    }
  }
  return qi === q.length ? score : 0;
}

function showQuickOpen() {
  if (!state.allImages.length) return;
  const overlay = document.getElementById('quick-open');
  const input = document.getElementById('quick-open-input');
  overlay.classList.remove('hidden');
  input.value = '';
  input.focus();
  renderQuickOpenResults('');
}

function hideQuickOpen() {
  document.getElementById('quick-open').classList.add('hidden');
}

let quickOpenSelectedIdx = 0;

function renderQuickOpenResults(query) {
  const container = document.getElementById('quick-open-results');
  container.innerHTML = '';
  quickOpenSelectedIdx = 0;

  let results;
  if (!query) {
    results = state.filteredImages.slice(0, 50).map(p => ({ path: p, score: 0 }));
  } else {
    results = [];
    for (const p of state.allImages) {
      const name = basename(p);
      const score = fuzzyMatch(query, name);
      if (score > 0) results.push({ path: p, score });
    }
    results.sort((a, b) => b.score - a.score);
    results = results.slice(0, 50);
  }

  for (let i = 0; i < results.length; i++) {
    const { path: imgPath } = results[i];
    const item = document.createElement('div');
    item.className = 'quick-open-item' + (i === 0 ? ' selected' : '');
    item.dataset.idx = i;
    const thumb = document.createElement('img');
    thumb.className = 'quick-open-thumb';
    thumb.src = toFileUrl(imgPath);
    thumb.loading = 'lazy';
    const nameEl = document.createElement('span');
    nameEl.className = 'quick-open-name';
    nameEl.textContent = basename(imgPath);
    const pathEl = document.createElement('span');
    pathEl.className = 'quick-open-path';
    setTruncatedPath(pathEl, relativePath(imgPath));
    item.appendChild(thumb);
    item.appendChild(nameEl);
    item.appendChild(pathEl);
    item.dataset.imgpath = imgPath;
    item.addEventListener('click', () => selectQuickOpenResult(imgPath));
    item.addEventListener('mouseenter', () => {
      container.querySelectorAll('.quick-open-item').forEach(el => el.classList.remove('selected'));
      item.classList.add('selected');
      quickOpenSelectedIdx = i;
    });
    container.appendChild(item);
  }
}

function selectQuickOpenResult(imgPath) {
  hideQuickOpen();
  const idx = state.filteredImages.indexOf(imgPath);
  if (idx >= 0) {
    state.selectedImages.clear();
    state.selectedImages.add(imgPath);
    state.lastClickedIndex = idx;
    keyNavCursor = idx;
    grid.scrollToIndex(idx);
    syncSelectionClasses();
    updateDetailPanel();
  }
}

function setupQuickOpen() {
  const overlay = document.getElementById('quick-open');
  const input = document.getElementById('quick-open-input');

  overlay.querySelector('.quick-open-backdrop').addEventListener('click', hideQuickOpen);

  let debounce = null;
  input.addEventListener('input', () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => renderQuickOpenResults(input.value.trim()), 80);
  });

  input.addEventListener('keydown', (e) => {
    const items = document.querySelectorAll('.quick-open-item');
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      quickOpenSelectedIdx = Math.min(quickOpenSelectedIdx + 1, items.length - 1);
      items.forEach((el, i) => el.classList.toggle('selected', i === quickOpenSelectedIdx));
      items[quickOpenSelectedIdx]?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      quickOpenSelectedIdx = Math.max(quickOpenSelectedIdx - 1, 0);
      items.forEach((el, i) => el.classList.toggle('selected', i === quickOpenSelectedIdx));
      items[quickOpenSelectedIdx]?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const selected = items[quickOpenSelectedIdx];
      if (selected?.dataset.imgpath) {
        selectQuickOpenResult(selected.dataset.imgpath);
      }
    } else if (e.key === 'Escape') {
      hideQuickOpen();
    }
  });
}

// ===== Recent Images =====
function trackRecentImage(imagePath) {
  if (!state.metadata) return;
  if (!state.metadata.recentImages) state.metadata.recentImages = [];
  state.metadata.recentImages = [imagePath, ...state.metadata.recentImages.filter(p => p !== imagePath)].slice(0, 20);
  scheduleSave();
  renderRecentImages();
}

function renderRecentImages() {
  const section = document.getElementById('recent-images');
  const list = document.getElementById('recent-images-list');
  const recent = (state.metadata?.recentImages || []).filter(p => state.allImages.includes(p));
  if (recent.length === 0) {
    section.classList.add('hidden');
    return;
  }
  section.classList.remove('hidden');
  list.innerHTML = '';
  for (const imgPath of recent) {
    const item = document.createElement('div');
    item.className = 'recent-image-item';
    item.title = relativePath(imgPath);
    const thumb = document.createElement('img');
    thumb.className = 'recent-image-thumb';
    thumb.src = toFileUrl(imgPath);
    thumb.loading = 'lazy';
    const name = document.createElement('span');
    name.className = 'recent-image-name';
    name.textContent = basename(imgPath);
    item.appendChild(thumb);
    item.appendChild(name);
    item.addEventListener('click', () => {
      const idx = state.filteredImages.indexOf(imgPath);
      if (idx >= 0) {
        state.selectedImages.clear();
        state.selectedImages.add(imgPath);
        state.lastClickedIndex = idx;
        keyNavCursor = idx;
        grid.scrollToIndex(idx);
        syncSelectionClasses();
        updateDetailPanel();
      }
    });
    list.appendChild(item);
  }
}

function setupRecentImages() {
  const header = document.getElementById('recent-images-header');
  const toggle = document.getElementById('recent-images-toggle');
  const list = document.getElementById('recent-images-list');
  header.addEventListener('click', () => {
    recentImagesCollapsed = !recentImagesCollapsed;
    toggle.classList.toggle('collapsed', recentImagesCollapsed);
    list.classList.toggle('collapsed', recentImagesCollapsed);
  });
}

// ===== Helpers =====
function escHtml(s) {
  const div = document.createElement('div');
  div.textContent = s;
  return div.innerHTML;
}

function escAttr(s) {
  return s.replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function basename(p) {
  return p.split('/').pop();
}

async function readAllDimensions(files, onProgress) {
  // Use IPC for Electron (reads file headers), Image objects for web
  if (window.api.getAllDimensions) {
    return window.api.getAllDimensions(files, onProgress);
  }
  // Web fallback: batch Image loading
  const dims = {};
  const BATCH = 50;
  for (let i = 0; i < files.length; i += BATCH) {
    const batch = files.slice(i, i + BATCH);
    await Promise.all(batch.map(p => new Promise(resolve => {
      const img = new Image();
      img.onload = () => { dims[p] = { width: img.naturalWidth, height: img.naturalHeight }; resolve(); };
      img.onerror = resolve;
      img.src = toFileUrl(p);
    })));
    if (onProgress && (i + BATCH) % 500 < BATCH) onProgress(Math.min(i + BATCH, files.length));
  }
  return dims;
}

function toFileUrl(absolutePath) {
  // Web mode: use blob URLs created during scan
  if (window._blobUrls && window._blobUrls.has(absolutePath)) {
    return window._blobUrls.get(absolutePath);
  }
  return 'file://' + absolutePath.split('/').map(encodeURIComponent).join('/');
}

// ===== Carousel =====
const carousel = {
  items: [],
  currentIndex: 0,
  active: false,
  zoom: 1,
  panX: 0,
  panY: 0,
  baseW: 0,
  baseH: 0,
  isPanning: false,
  didDrag: false,
  panStartX: 0,
  panStartY: 0,
  panStartPanX: 0,
  panStartPanY: 0,
  viewStates: new Map(), // index -> { zoom, panX, panY }
};

function openCarousel(items, startIndex) {
  carousel.items = items;
  carousel.currentIndex = startIndex || 0;
  carousel.active = true;
  carousel.viewStates.clear();
  document.getElementById('carousel').classList.remove('hidden');
  // Restore saved bg mode
  const saved = state.metadata?.carouselBgMode?.[getThemeKey()];
  const mode = saved?.mode || 'dark';
  const color = saved?.color || '#000000';
  applyBgMode(document.getElementById('carousel-image-wrapper'), mode, color);
  const bar = document.getElementById('carousel-bg-bar');
  for (const btn of bar.querySelectorAll('button')) btn.classList.toggle('active', btn.dataset.bg === mode);
  document.getElementById('carousel-bg-input').value = color;
  const multi = items.length > 1;
  document.getElementById('carousel-prev').style.display = multi ? '' : 'none';
  document.getElementById('carousel-next').style.display = multi ? '' : 'none';
  document.getElementById('carousel-counter').style.display = multi ? '' : 'none';
  loadCarouselImage();
  refreshExternalEditor();
}

function closeCarousel() {
  carousel.active = false;
  carousel.viewStates.clear();
  if (spriteGrid.playing) spriteAnimStop();
  document.getElementById('carousel-image').style.visibility = '';
  document.getElementById('carousel').classList.add('hidden');
  // Reset sprite grid UI
  spriteGrid.enabled = false;
  document.getElementById('carousel-sprite-bar').classList.add('hidden');
  document.getElementById('carousel-sprite-toggle').classList.remove('active');
  const canvas = document.getElementById('carousel-grid-overlay');
  if (canvas) { canvas.width = 0; canvas.height = 0; }
  // Reset region select UI
  regionSelect.enabled = false;
  regionSelect.region = null;
  document.getElementById('carousel-region-bar').classList.add('hidden');
  document.getElementById('carousel-region-toggle').classList.remove('active');
  const regionCanvas = document.getElementById('carousel-region-overlay');
  if (regionCanvas) { regionCanvas.classList.add('hidden'); regionCanvas.width = 0; }
}

function saveCarouselView() {
  carousel.viewStates.set(carousel.currentIndex, {
    zoom: carousel.zoom,
    panX: carousel.panX,
    panY: carousel.panY,
  });
}

function loadCarouselImage() {
  const img = document.getElementById('carousel-image');
  img.src = toFileUrl(carousel.items[carousel.currentIndex]);
  document.getElementById('carousel-filename').textContent = basename(carousel.items[carousel.currentIndex]);
  document.getElementById('carousel-counter').textContent = `${carousel.currentIndex + 1} / ${carousel.items.length}`;
  // Load sprite config for this image
  if (spriteGrid.enabled) {
    const config = getSpriteConfig(carousel.items[carousel.currentIndex]);
    if (config) {
      spriteGrid.cols = config.cols;
      spriteGrid.rows = config.rows;
      document.getElementById('sprite-cols').value = config.cols;
      document.getElementById('sprite-rows').value = config.rows;
    } else {
      spriteGrid.cols = 1;
      spriteGrid.rows = 1;
      document.getElementById('sprite-cols').value = 1;
      document.getElementById('sprite-rows').value = 1;
    }
    document.getElementById('sprite-play').disabled = (spriteGrid.cols * spriteGrid.rows <= 1);
  }
}

function carouselNav(delta) {
  if (carousel.items.length <= 1) return;
  if (spriteGrid.playing) spriteAnimStop();
  if (spriteGrid.isolated) spriteExitIsolation();
  document.getElementById('carousel-image').style.visibility = '';
  saveCarouselView();
  carousel.currentIndex = (carousel.currentIndex + delta + carousel.items.length) % carousel.items.length;
  loadCarouselImage();
}

// ===== Region Select =====
const regionSelect = {
  enabled: false,
  dragging: false,
  dragMode: null, // 'draw' | 'edge-top' | 'edge-bottom' | 'edge-left' | 'edge-right'
  startX: 0, startY: 0,
  dragStartRegion: null, // snapshot of region at drag start for edge adjustments
  // Region in image pixel coordinates (not display coords)
  region: null, // { x, y, w, h } in image pixels
};

const EDGE_THRESHOLD = 8; // pixels in display coords for edge hit detection

function regionImageToDisplay(r) {
  const img = document.getElementById('carousel-image');
  if (!img.naturalWidth || !r) return null;
  const z = carousel.zoom;
  const dispW = carousel.baseW * z;
  const dispH = carousel.baseH * z;
  return {
    x: carousel.panX + (r.x / img.naturalWidth) * dispW,
    y: carousel.panY + (r.y / img.naturalHeight) * dispH,
    w: (r.w / img.naturalWidth) * dispW,
    h: (r.h / img.naturalHeight) * dispH,
  };
}

function regionHitTest(dispX, dispY) {
  // Returns which edge the cursor is near, or null
  if (!regionSelect.region) return null;
  const dr = regionImageToDisplay(regionSelect.region);
  if (!dr) return null;
  const t = EDGE_THRESHOLD;
  const inX = dispX >= dr.x - t && dispX <= dr.x + dr.w + t;
  const inY = dispY >= dr.y - t && dispY <= dr.y + dr.h + t;
  if (!inX || !inY) return null;

  const nearTop = Math.abs(dispY - dr.y) < t;
  const nearBottom = Math.abs(dispY - (dr.y + dr.h)) < t;
  const nearLeft = Math.abs(dispX - dr.x) < t;
  const nearRight = Math.abs(dispX - (dr.x + dr.w)) < t;

  if (nearTop) return 'edge-top';
  if (nearBottom) return 'edge-bottom';
  if (nearLeft) return 'edge-left';
  if (nearRight) return 'edge-right';
  return null;
}

function regionEdgeCursor(edge) {
  switch (edge) {
    case 'edge-top': case 'edge-bottom': return 'ns-resize';
    case 'edge-left': case 'edge-right': return 'ew-resize';
    default: return 'crosshair';
  }
}

function regionApplyZoomPan(wrapper, e) {
  if (!carousel.baseW) return;
  const isMeta = e.metaKey || e.ctrlKey;

  if (isMeta) {
    // Cmd/Ctrl + wheel = zoom
    const rect = wrapper.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const oldZoom = carousel.zoom;
    const factor = e.deltaY > 0 ? 1 / 1.08 : 1.08;
    carousel.zoom = Math.max(1, Math.min(40, carousel.zoom * factor));
    if (carousel.zoom <= 1) {
      carousel.zoom = 1;
      carousel.panX = (wrapper.clientWidth - carousel.baseW) / 2;
      carousel.panY = (wrapper.clientHeight - carousel.baseH) / 2;
    } else {
      const ix = (mx - carousel.panX) / oldZoom;
      const iy = (my - carousel.panY) / oldZoom;
      carousel.panX = mx - ix * carousel.zoom;
      carousel.panY = my - iy * carousel.zoom;
    }
  } else if (e.shiftKey) {
    // Shift + wheel = pan horizontal
    carousel.panX -= e.deltaY;
  } else {
    // Wheel = pan vertical
    carousel.panY -= e.deltaY;
  }

  const img = document.getElementById('carousel-image');
  img.style.transform = `translate(${carousel.panX}px, ${carousel.panY}px) scale(${carousel.zoom})`;
  drawGridOverlay();
  drawRegionOverlay();
}

function regionFinishDraw() {
  regionSelect.dragging = false;
  regionSelect.dragMode = null;
  regionSelect.dragStartRegion = null;
  if (regionSelect.region && regionSelect.region.w > 0 && regionSelect.region.h > 0) {
    document.getElementById('region-clear').style.display = '';
    document.getElementById('region-tile-preview').style.display = '';
    document.getElementById('region-export').style.display = '';
    document.getElementById('region-capture').style.display = '';
  }
}

function setupRegionSelect() {
  const toggleBtn = document.getElementById('carousel-region-toggle');
  const bar = document.getElementById('carousel-region-bar');
  const canvas = document.getElementById('carousel-region-overlay');
  const clearBtn = document.getElementById('region-clear');

  toggleBtn.addEventListener('click', () => {
    regionSelect.enabled = !regionSelect.enabled;
    bar.classList.toggle('hidden', !regionSelect.enabled);
    canvas.classList.toggle('hidden', !regionSelect.enabled);
    toggleBtn.classList.toggle('active', regionSelect.enabled);
    if (regionSelect.enabled) {
      canvas.width = canvas.parentElement.clientWidth;
      canvas.height = canvas.parentElement.clientHeight;
      drawRegionOverlay();
    } else {
      regionSelect.region = null;
      clearBtn.style.display = 'none';
      document.getElementById('region-tile-preview').style.display = 'none';
      document.getElementById('region-export').style.display = 'none';
      document.getElementById('region-capture').style.display = 'none';
      document.getElementById('region-info').textContent = 'Drag to select a region';
    }
    // Refit image to account for bar height change
    setTimeout(() => { if (carousel.refit) carousel.refit(); }, 0);
  });

  clearBtn.addEventListener('click', () => {
    regionSelect.region = null;
    clearBtn.style.display = 'none';
    document.getElementById('region-tile-preview').style.display = 'none';
    document.getElementById('region-export').style.display = 'none';
    document.getElementById('region-capture').style.display = 'none';
    document.getElementById('region-info').textContent = 'Drag to select a region';
    drawRegionOverlay();
  });

  // Mouse down: start drawing or start edge drag
  canvas.addEventListener('mousedown', (e) => {
    if (!regionSelect.enabled || e.button !== 0) return;
    const rect = canvas.getBoundingClientRect();
    const dx = e.clientX - rect.left;
    const dy = e.clientY - rect.top;

    const edge = regionHitTest(dx, dy);
    if (edge) {
      // Start edge adjustment
      regionSelect.dragging = true;
      regionSelect.dragMode = edge;
      regionSelect.startX = dx;
      regionSelect.startY = dy;
      regionSelect.dragStartRegion = { ...regionSelect.region };
    } else {
      // Start new region draw
      regionSelect.dragging = true;
      regionSelect.dragMode = 'draw';
      regionSelect.startX = dx;
      regionSelect.startY = dy;
    }
  });

  // Mouse move: draw region, adjust edge, or update cursor
  canvas.addEventListener('mousemove', (e) => {
    const rect = canvas.getBoundingClientRect();
    const dx = e.clientX - rect.left;
    const dy = e.clientY - rect.top;

    if (!regionSelect.dragging) {
      // Update cursor based on hover
      const edge = regionHitTest(dx, dy);
      canvas.style.cursor = regionEdgeCursor(edge);
      return;
    }

    if (regionSelect.dragMode === 'draw') {
      const region = displayToImageRegion(regionSelect.startX, regionSelect.startY, dx, dy);
      if (region) {
        regionSelect.region = region;
        drawRegionOverlay();
        updateRegionInfo();
      }
    } else if (regionSelect.dragMode && regionSelect.dragStartRegion) {
      // Edge adjustment: convert mouse delta to image pixel delta
      const img = document.getElementById('carousel-image');
      if (!img.naturalWidth) return;
      const z = carousel.zoom;
      const dispW = carousel.baseW * z;
      const dispH = carousel.baseH * z;
      const pxPerImgX = dispW / img.naturalWidth;
      const pxPerImgY = dispH / img.naturalHeight;

      const ddx = dx - regionSelect.startX;
      const ddy = dy - regionSelect.startY;
      const sr = regionSelect.dragStartRegion;
      const r = { ...sr };

      switch (regionSelect.dragMode) {
        case 'edge-top': {
          const shift = Math.round(ddy / pxPerImgY);
          r.y = Math.max(0, Math.min(sr.y + sr.h - 1, sr.y + shift));
          r.h = sr.y + sr.h - r.y;
          break;
        }
        case 'edge-bottom': {
          const shift = Math.round(ddy / pxPerImgY);
          r.h = Math.max(1, Math.min(img.naturalHeight - sr.y, sr.h + shift));
          break;
        }
        case 'edge-left': {
          const shift = Math.round(ddx / pxPerImgX);
          r.x = Math.max(0, Math.min(sr.x + sr.w - 1, sr.x + shift));
          r.w = sr.x + sr.w - r.x;
          break;
        }
        case 'edge-right': {
          const shift = Math.round(ddx / pxPerImgX);
          r.w = Math.max(1, Math.min(img.naturalWidth - sr.x, sr.w + shift));
          break;
        }
      }

      regionSelect.region = r;
      drawRegionOverlay();
      updateRegionInfo();
    }
  });

  canvas.addEventListener('mouseup', () => regionFinishDraw());
  canvas.addEventListener('mouseleave', () => {
    if (regionSelect.dragging) regionFinishDraw();
  });

  // Wheel: pan and zoom during region select
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    regionApplyZoomPan(document.getElementById('carousel-image-wrapper'), e);
  });
}

function displayToImageRegion(dx1, dy1, dx2, dy2) {
  const img = document.getElementById('carousel-image');
  if (!img.naturalWidth) return null;

  const z = carousel.zoom;
  const px = carousel.panX;
  const py = carousel.panY;
  const dispW = carousel.baseW * z;
  const dispH = carousel.baseH * z;

  // Convert display coords to image pixel coords
  const ix1 = Math.round(((Math.min(dx1, dx2) - px) / dispW) * img.naturalWidth);
  const iy1 = Math.round(((Math.min(dy1, dy2) - py) / dispH) * img.naturalHeight);
  const ix2 = Math.round(((Math.max(dx1, dx2) - px) / dispW) * img.naturalWidth);
  const iy2 = Math.round(((Math.max(dy1, dy2) - py) / dispH) * img.naturalHeight);

  // Clamp to image bounds
  const x = Math.max(0, Math.min(ix1, img.naturalWidth));
  const y = Math.max(0, Math.min(iy1, img.naturalHeight));
  const w = Math.max(0, Math.min(ix2, img.naturalWidth) - x);
  const h = Math.max(0, Math.min(iy2, img.naturalHeight) - y);

  return { x, y, w, h };
}

function drawRegionOverlay() {
  const canvas = document.getElementById('carousel-region-overlay');
  if (!regionSelect.enabled) return;
  const wrapper = canvas.parentElement;
  canvas.width = wrapper.clientWidth;
  canvas.height = wrapper.clientHeight;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  if (!regionSelect.region || regionSelect.region.w <= 0 || regionSelect.region.h <= 0) return;

  const img = document.getElementById('carousel-image');
  if (!img.naturalWidth) return;

  const z = carousel.zoom;
  const px = carousel.panX;
  const py = carousel.panY;
  const dispW = carousel.baseW * z;
  const dispH = carousel.baseH * z;
  const r = regionSelect.region;

  // Convert image pixel coords back to display coords
  const dx = px + (r.x / img.naturalWidth) * dispW;
  const dy = py + (r.y / img.naturalHeight) * dispH;
  const dw = (r.w / img.naturalWidth) * dispW;
  const dh = (r.h / img.naturalHeight) * dispH;

  // Draw dimmed overlay outside selection
  ctx.fillStyle = 'rgba(0, 0, 0, 0.4)';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.clearRect(dx, dy, dw, dh);

  // Draw selection border
  ctx.strokeStyle = 'rgba(88, 166, 255, 0.8)';
  ctx.lineWidth = 2;
  ctx.setLineDash([4, 4]);
  ctx.strokeRect(dx, dy, dw, dh);

  // Draw edge handles (small rectangles at midpoints)
  ctx.setLineDash([]);
  ctx.fillStyle = 'rgba(88, 166, 255, 0.9)';
  const hs = 4; // handle half-size
  // Top
  ctx.fillRect(dx + dw / 2 - hs, dy - hs, hs * 2, hs * 2);
  // Bottom
  ctx.fillRect(dx + dw / 2 - hs, dy + dh - hs, hs * 2, hs * 2);
  // Left
  ctx.fillRect(dx - hs, dy + dh / 2 - hs, hs * 2, hs * 2);
  // Right
  ctx.fillRect(dx + dw - hs, dy + dh / 2 - hs, hs * 2, hs * 2);
}

function updateRegionInfo() {
  const r = regionSelect.region;
  if (!r || r.w <= 0 || r.h <= 0) {
    document.getElementById('region-info').textContent = 'Drag to select a region';
    return;
  }
  document.getElementById('region-info').textContent = `${r.w}x${r.h} at (${r.x}, ${r.y})`;
}

// ===== Tiled Preview =====
let tileGridSize = 3;

function showTilePreview() {
  if (!regionSelect.region || regionSelect.region.w <= 0 || regionSelect.region.h <= 0) return;
  document.getElementById('tile-preview').classList.remove('hidden');
  renderTilePreview();
}

function hideTilePreview() {
  document.getElementById('tile-preview').classList.add('hidden');
}

function renderTilePreview() {
  const canvas = document.getElementById('tile-preview-canvas');
  const img = document.getElementById('carousel-image');
  const r = regionSelect.region;
  if (!img.naturalWidth || !r) return;

  const n = tileGridSize;
  // Scale so tile preview fits in viewport nicely
  const maxDim = Math.min(window.innerWidth * 0.8, window.innerHeight * 0.75);
  const tileScale = Math.min(maxDim / (r.w * n), maxDim / (r.h * n));
  const scale = Math.max(1, Math.floor(tileScale)); // integer scale for crisp pixels

  canvas.width = r.w * n * scale;
  canvas.height = r.h * n * scale;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;

  for (let row = 0; row < n; row++) {
    for (let col = 0; col < n; col++) {
      ctx.drawImage(img, r.x, r.y, r.w, r.h,
        col * r.w * scale, row * r.h * scale, r.w * scale, r.h * scale);
    }
  }
}

function exportRegion() {
  const img = document.getElementById('carousel-image');
  const r = regionSelect.region;
  if (!img.naturalWidth || !r || r.w <= 0 || r.h <= 0) return;

  const canvas = document.createElement('canvas');
  canvas.width = r.w;
  canvas.height = r.h;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(img, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h);

  const originalName = basename(carousel.items[carousel.currentIndex]);
  const nameNoExt = originalName.replace(/\.[^.]+$/, '');
  const defaultName = `${nameNoExt}_region_${r.x}_${r.y}_${r.w}x${r.h}.png`;

  canvas.toBlob(async (blob) => {
    if (!blob) return;
    const btn = document.getElementById('region-export');
    if (window.api.saveFileDialog) {
      const buffer = await blob.arrayBuffer();
      const result = await window.api.saveFileDialog(defaultName, new Uint8Array(buffer));
      if (result) {
        btn.textContent = 'Saved!';
        setTimeout(() => { btn.textContent = 'Export Region'; }, 1500);
      }
    } else {
      try {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        btn.textContent = 'Copied!';
        setTimeout(() => { btn.textContent = 'Export Region'; }, 1500);
      } catch {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = defaultName;
        a.click();
        URL.revokeObjectURL(url);
        btn.textContent = 'Downloaded!';
        setTimeout(() => { btn.textContent = 'Export Region'; }, 1500);
      }
    }
  }, 'image/png');
}

function captureFrame() {
  const img = document.getElementById('carousel-image');
  if (!img.naturalWidth || !spriteGrid.isolated) return;

  const cols = spriteGrid.cols;
  const rows = spriteGrid.rows;
  const frameW = img.naturalWidth / cols;
  const frameH = img.naturalHeight / rows;
  const col = spriteGrid.isolatedFrame % cols;
  const row = Math.floor(spriteGrid.isolatedFrame / cols);

  const canvas = document.createElement('canvas');
  canvas.width = frameW;
  canvas.height = frameH;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(img, col * frameW, row * frameH, frameW, frameH, 0, 0, frameW, frameH);

  const imageData = ctx.getImageData(0, 0, frameW, frameH);
  const sourceName = basename(carousel.items[carousel.currentIndex]);

  state.capturedRegions.push({
    imageData,
    width: frameW,
    height: frameH,
    sourceName: `${sourceName} [frame ${spriteGrid.isolatedFrame + 1}]`,
    id: Date.now() + '-' + Math.random().toString(36).slice(2, 6),
  });

  updateComposerBadge();

  const btn = document.getElementById('sprite-capture-frame');
  btn.textContent = 'Captured!';
  setTimeout(() => { btn.textContent = 'Capture Frame'; }, 1200);
}

function captureRegion() {
  const img = document.getElementById('carousel-image');
  const r = regionSelect.region;
  if (!img.naturalWidth || !r || r.w <= 0 || r.h <= 0) return;

  const canvas = document.createElement('canvas');
  canvas.width = r.w;
  canvas.height = r.h;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(img, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h);

  const imageData = ctx.getImageData(0, 0, r.w, r.h);
  const sourceName = basename(carousel.items[carousel.currentIndex]);

  state.capturedRegions.push({
    imageData,
    width: r.w,
    height: r.h,
    sourceName,
    id: Date.now() + '-' + Math.random().toString(36).slice(2, 6),
  });

  updateComposerBadge();

  const btn = document.getElementById('region-capture');
  btn.textContent = 'Captured!';
  setTimeout(() => { btn.textContent = 'Capture'; }, 1200);
}

function updateComposerBadge() {
  const count = state.capturedRegions.length;
  const badge = document.getElementById('composer-badge');
  const btn = document.getElementById('btn-composer');
  badge.textContent = count;
  btn.style.display = count > 0 ? '' : 'none';
}

function setupTilePreview() {
  document.getElementById('region-tile-preview').addEventListener('click', showTilePreview);
  document.getElementById('region-export').addEventListener('click', exportRegion);
  document.getElementById('region-capture').addEventListener('click', captureRegion);
  document.getElementById('tile-preview-close').addEventListener('click', hideTilePreview);
  document.getElementById('tile-preview').querySelector('.tile-preview-backdrop').addEventListener('click', hideTilePreview);

  const buttons = { 'tile-grid-3': 3, 'tile-grid-5': 5, 'tile-grid-7': 7 };
  for (const [id, size] of Object.entries(buttons)) {
    document.getElementById(id).addEventListener('click', () => {
      tileGridSize = size;
      document.querySelectorAll('.tile-preview-controls .btn-sm').forEach(b => b.classList.remove('active'));
      document.getElementById(id).classList.add('active');
      renderTilePreview();
    });
  }
}

// ===== Sprite Grid =====
const spriteGrid = {
  enabled: false,
  cols: 1,
  rows: 1,
  // Animation state
  playing: false,
  currentFrame: 0,
  animTimer: null,
  // Isolation state
  isolated: false,
  isolatedFrame: 0,
  // Held frame state (animation ended on last frame)
  heldFrame: false,
};

function getSpriteConfig(imagePath) {
  return state.metadata?.spriteConfigs?.[imagePath] || null;
}

function saveSpriteConfig(imagePath, cols, rows) {
  if (!state.metadata) return;
  if (!state.metadata.spriteConfigs) state.metadata.spriteConfigs = {};
  state.metadata.spriteConfigs[imagePath] = { cols, rows };
  scheduleSave();
}

function clearSpriteConfig(imagePath) {
  if (!state.metadata?.spriteConfigs) return;
  delete state.metadata.spriteConfigs[imagePath];
  scheduleSave();
}

function drawGridOverlay() {
  const canvas = document.getElementById('carousel-grid-overlay');
  const img = document.getElementById('carousel-image');
  const wrapper = document.getElementById('carousel-image-wrapper');
  if (!canvas || !spriteGrid.enabled || spriteGrid.cols <= 1 && spriteGrid.rows <= 1) {
    canvas.width = 0;
    canvas.height = 0;
    return;
  }

  // Match canvas to wrapper size
  canvas.width = wrapper.clientWidth;
  canvas.height = wrapper.clientHeight;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  // Get the image transform from carousel state
  const baseW = carousel.baseW;
  const baseH = carousel.baseH;
  if (!baseW || !baseH) return;

  const z = carousel.zoom;
  const px = carousel.panX;
  const py = carousel.panY;
  const dispW = baseW * z;
  const dispH = baseH * z;

  const cols = spriteGrid.cols;
  const rows = spriteGrid.rows;
  const cellW = dispW / cols;
  const cellH = dispH / rows;

  ctx.strokeStyle = 'rgba(88, 166, 255, 0.5)';
  ctx.lineWidth = 1;

  // Vertical lines
  for (let c = 1; c < cols; c++) {
    const x = Math.round(px + c * cellW) + 0.5;
    ctx.beginPath();
    ctx.moveTo(x, py);
    ctx.lineTo(x, py + dispH);
    ctx.stroke();
  }

  // Horizontal lines
  for (let r = 1; r < rows; r++) {
    const y = Math.round(py + r * cellH) + 0.5;
    ctx.beginPath();
    ctx.moveTo(px, y);
    ctx.lineTo(px + dispW, y);
    ctx.stroke();
  }

  // Border
  ctx.strokeStyle = 'rgba(88, 166, 255, 0.3)';
  ctx.strokeRect(Math.round(px) + 0.5, Math.round(py) + 0.5, Math.round(dispW), Math.round(dispH));

  // Frame info
  const totalFrames = cols * rows;
  const frameW = img.naturalWidth / cols;
  const frameH = img.naturalHeight / rows;
  document.getElementById('sprite-frame-info').textContent = `${totalFrames} frames (${Math.round(frameW)}x${Math.round(frameH)} each)`;
}

function spriteAnimStart() {
  if (spriteGrid.playing) return;
  const frames = getPlaybackFrames();
  if (frames.length <= 1) return;
  spriteGrid.playing = true;
  spriteGrid.heldFrame = false;
  spriteGrid.currentFrame = frames[0];
  const playBtn = document.getElementById('sprite-play');
  playBtn.innerHTML = '&#9646;&#9646; Pause (P)';
  spriteAnimShowFrame();
  spriteAnimSchedule();
}

function spriteAnimStop(holdFrame) {
  spriteGrid.playing = false;
  clearTimeout(spriteGrid.animTimer);
  spriteGrid.animTimer = null;
  const playBtn = document.getElementById('sprite-play');
  playBtn.innerHTML = '&#9654; Play (P)';
  spriteGrid.heldFrame = !!holdFrame;
  if (!holdFrame) {
    document.getElementById('carousel-image').style.visibility = '';
    drawGridOverlay();
  }
}

function getPlaybackFrames() {
  const rowSelect = document.getElementById('sprite-row-select');
  const rowVal = rowSelect?.value || 'all';
  const cols = spriteGrid.cols;
  const rows = spriteGrid.rows;
  if (rowVal === 'all') {
    return Array.from({ length: cols * rows }, (_, i) => i);
  }
  const row = parseInt(rowVal);
  return Array.from({ length: cols }, (_, c) => row * cols + c);
}

function spriteAnimSchedule() {
  if (!spriteGrid.playing) return;
  const ms = parseInt(document.getElementById('sprite-frame-time').value) || 200;
  spriteGrid.animTimer = setTimeout(() => {
    const frames = getPlaybackFrames();
    const curIdx = frames.indexOf(spriteGrid.currentFrame);
    const nextIdx = curIdx + 1;
    if (nextIdx >= frames.length) {
      if (document.getElementById('sprite-loop').checked) {
        spriteGrid.currentFrame = frames[0];
      } else {
        spriteAnimStop(true); // hold on last frame
        return;
      }
    } else {
      spriteGrid.currentFrame = frames[nextIdx];
    }
    spriteAnimShowFrame();
    spriteAnimSchedule();
  }, ms);
}

function spriteAnimShowFrame() {
  const img = document.getElementById('carousel-image');
  const canvas = document.getElementById('carousel-grid-overlay');
  const wrapper = document.getElementById('carousel-image-wrapper');
  if (!img.naturalWidth) return;

  const cols = spriteGrid.cols;
  const rows = spriteGrid.rows;
  const frameW = img.naturalWidth / cols;
  const frameH = img.naturalHeight / rows;
  const col = spriteGrid.currentFrame % cols;
  const row = Math.floor(spriteGrid.currentFrame / cols);

  // Use canvas to render just this frame
  canvas.width = wrapper.clientWidth;
  canvas.height = wrapper.clientHeight;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  // Scale frame to fit wrapper, centered
  const scale = Math.min(canvas.width / frameW, canvas.height / frameH);
  const dw = frameW * scale;
  const dh = frameH * scale;
  const dx = (canvas.width - dw) / 2;
  const dy = (canvas.height - dh) / 2;

  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(img, col * frameW, row * frameH, frameW, frameH, dx, dy, dw, dh);

  // Hide the original image during animation
  img.style.visibility = 'hidden';

  // Update frame info
  const totalFrames = cols * rows;
  document.getElementById('sprite-frame-info').textContent = `Frame ${spriteGrid.currentFrame + 1}/${totalFrames} (${Math.round(frameW)}x${Math.round(frameH)})`;
}

function spriteIsolateFrame(frameIdx) {
  const img = document.getElementById('carousel-image');
  const canvas = document.getElementById('carousel-grid-overlay');
  const wrapper = document.getElementById('carousel-image-wrapper');
  if (!img.naturalWidth) return;

  const cols = spriteGrid.cols;
  const rows = spriteGrid.rows;
  const totalFrames = cols * rows;
  if (frameIdx < 0 || frameIdx >= totalFrames) return;

  spriteGrid.isolated = true;
  spriteGrid.isolatedFrame = frameIdx;
  if (spriteGrid.playing) spriteAnimStop();
  document.getElementById('sprite-export-frame').style.display = '';
  document.getElementById('sprite-capture-frame').style.display = '';

  const frameW = img.naturalWidth / cols;
  const frameH = img.naturalHeight / rows;
  const col = frameIdx % cols;
  const row = Math.floor(frameIdx / cols);

  canvas.width = wrapper.clientWidth;
  canvas.height = wrapper.clientHeight;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  const scale = Math.min(canvas.width / frameW, canvas.height / frameH);
  const dw = frameW * scale;
  const dh = frameH * scale;
  const dx = (canvas.width - dw) / 2;
  const dy = (canvas.height - dh) / 2;

  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(img, col * frameW, row * frameH, frameW, frameH, dx, dy, dw, dh);

  img.style.visibility = 'hidden';
  document.getElementById('sprite-frame-info').textContent = `Frame ${frameIdx + 1}/${totalFrames} (${Math.round(frameW)}x${Math.round(frameH)}) — Click canvas or press Esc to go back`;

  // Show back button
  let backBtn = document.getElementById('sprite-back-btn');
  if (!backBtn) {
    backBtn = document.createElement('button');
    backBtn.id = 'sprite-back-btn';
    backBtn.className = 'btn-sm btn-secondary';
    backBtn.textContent = 'Back to Sheet';
    backBtn.addEventListener('click', spriteExitIsolation);
    document.getElementById('carousel-sprite-bar').appendChild(backBtn);
  }
  backBtn.style.display = '';
}

function spriteExitIsolation() {
  spriteGrid.isolated = false;
  document.getElementById('carousel-image').style.visibility = '';
  document.getElementById('sprite-export-frame').style.display = 'none';
  document.getElementById('sprite-capture-frame').style.display = 'none';
  const backBtn = document.getElementById('sprite-back-btn');
  if (backBtn) backBtn.style.display = 'none';
  drawGridOverlay();
}

function spriteExportFrame() {
  const img = document.getElementById('carousel-image');
  if (!img.naturalWidth || !spriteGrid.isolated) return;

  const cols = spriteGrid.cols;
  const rows = spriteGrid.rows;
  const frameW = img.naturalWidth / cols;
  const frameH = img.naturalHeight / rows;
  const col = spriteGrid.isolatedFrame % cols;
  const row = Math.floor(spriteGrid.isolatedFrame / cols);

  const canvas = document.createElement('canvas');
  canvas.width = frameW;
  canvas.height = frameH;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(img, col * frameW, row * frameH, frameW, frameH, 0, 0, frameW, frameH);

  const originalName = basename(carousel.items[carousel.currentIndex]);
  const nameNoExt = originalName.replace(/\.[^.]+$/, '');
  const defaultName = `${nameNoExt}_frame_${String(spriteGrid.isolatedFrame + 1).padStart(2, '0')}.png`;

  canvas.toBlob(async (blob) => {
    if (!blob) return;
    const btn = document.getElementById('sprite-export-frame');

    if (window.api.saveFileDialog) {
      // Electron: save to file via dialog
      const buffer = await blob.arrayBuffer();
      const result = await window.api.saveFileDialog(defaultName, new Uint8Array(buffer));
      if (result) {
        btn.textContent = 'Saved!';
        setTimeout(() => { btn.textContent = 'Export Frame'; }, 1500);
      }
    } else {
      // Web: copy to clipboard
      try {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        btn.textContent = 'Copied!';
        setTimeout(() => { btn.textContent = 'Export Frame'; }, 1500);
      } catch {
        // Fallback: download
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = defaultName;
        a.click();
        URL.revokeObjectURL(url);
        btn.textContent = 'Downloaded!';
        setTimeout(() => { btn.textContent = 'Export Frame'; }, 1500);
      }
    }
  }, 'image/png');
}

function spriteIsolateNav(delta) {
  if (!spriteGrid.isolated) return;
  const totalFrames = spriteGrid.cols * spriteGrid.rows;
  let next = spriteGrid.isolatedFrame + delta;
  if (next < 0) next = totalFrames - 1;
  if (next >= totalFrames) next = 0;
  spriteIsolateFrame(next);
}

function setupSpriteGrid() {
  const toggleBtn = document.getElementById('carousel-sprite-toggle');
  const bar = document.getElementById('carousel-sprite-bar');
  const colsInput = document.getElementById('sprite-cols');
  const rowsInput = document.getElementById('sprite-rows');
  const clearBtn = document.getElementById('sprite-grid-clear');
  let applyDebounce = null;

  toggleBtn.addEventListener('click', () => {
    spriteGrid.enabled = !spriteGrid.enabled;
    bar.classList.toggle('hidden', !spriteGrid.enabled);
    toggleBtn.classList.toggle('active', spriteGrid.enabled);
    if (spriteGrid.enabled) {
      // Load saved config for current image
      const config = getSpriteConfig(carousel.items[carousel.currentIndex]);
      if (config) {
        colsInput.value = config.cols;
        rowsInput.value = config.rows;
        spriteGrid.cols = config.cols;
        spriteGrid.rows = config.rows;
      }
      applyGrid();
    }
    // Refit image to account for bar height change
    setTimeout(() => { if (carousel.refit) carousel.refit(); }, 0);
  });

  function applyGrid() {
    if (spriteGrid.playing) spriteAnimStop();
    if (spriteGrid.isolated) spriteExitIsolation();
    document.getElementById('carousel-image').style.visibility = '';
    spriteGrid.cols = Math.max(1, parseInt(colsInput.value) || 1);
    spriteGrid.rows = Math.max(1, parseInt(rowsInput.value) || 1);
    colsInput.value = spriteGrid.cols;
    rowsInput.value = spriteGrid.rows;
    saveSpriteConfig(carousel.items[carousel.currentIndex], spriteGrid.cols, spriteGrid.rows);
    const hasGrid = spriteGrid.cols * spriteGrid.rows > 1;
    document.getElementById('sprite-play').disabled = !hasGrid;
    document.getElementById('carousel-grid-overlay').classList.toggle('interactive', hasGrid);
    // Populate row selector
    const rowSelect = document.getElementById('sprite-row-select');
    rowSelect.disabled = !hasGrid;
    rowSelect.innerHTML = '<option value="all">All Rows</option>';
    if (hasGrid && spriteGrid.rows > 1) {
      for (let r = 0; r < spriteGrid.rows; r++) {
        const opt = document.createElement('option');
        opt.value = r;
        opt.textContent = `Row ${r + 1}`;
        rowSelect.appendChild(opt);
      }
    }
    drawGridOverlay();
  }

  // Auto-apply on input change (debounced)
  function onGridInputChange() {
    clearTimeout(applyDebounce);
    applyDebounce = setTimeout(applyGrid, 200);
  }
  colsInput.addEventListener('input', onGridInputChange);
  rowsInput.addEventListener('input', onGridInputChange);

  clearBtn.addEventListener('click', () => {
    if (spriteGrid.playing) spriteAnimStop();
    if (spriteGrid.isolated) spriteExitIsolation();
    document.getElementById('carousel-image').style.visibility = '';
    spriteGrid.cols = 1;
    spriteGrid.rows = 1;
    colsInput.value = 1;
    rowsInput.value = 1;
    clearSpriteConfig(carousel.items[carousel.currentIndex]);
    document.getElementById('sprite-play').disabled = true;
    document.getElementById('carousel-grid-overlay').classList.remove('interactive');
    drawGridOverlay();
  });

  // Grid cell click for frame isolation
  const gridCanvas = document.getElementById('carousel-grid-overlay');
  gridCanvas.addEventListener('click', (e) => {
    if (!spriteGrid.enabled || spriteGrid.cols <= 1 && spriteGrid.rows <= 1) return;
    if (spriteGrid.playing) return;
    if (spriteGrid.isolated) {
      spriteExitIsolation();
      return;
    }

    const rect = gridCanvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;

    const z = carousel.zoom;
    const dispW = carousel.baseW * z;
    const dispH = carousel.baseH * z;
    const px = carousel.panX;
    const py = carousel.panY;

    // Check if click is within the image bounds
    if (x < px || x > px + dispW || y < py || y > py + dispH) return;

    const relX = (x - px) / dispW;
    const relY = (y - py) / dispH;
    const col = Math.floor(relX * spriteGrid.cols);
    const row = Math.floor(relY * spriteGrid.rows);
    const frameIdx = row * spriteGrid.cols + col;

    spriteIsolateFrame(frameIdx);
  });

  // Animation controls
  const playBtn = document.getElementById('sprite-play');
  const frameTimeInput = document.getElementById('sprite-frame-time');

  // Load default frame time from metadata
  const defaultFrameTime = state.metadata?.defaultFrameTime || 200;
  frameTimeInput.value = defaultFrameTime;

  playBtn.addEventListener('click', () => {
    if (spriteGrid.playing) {
      spriteAnimStop();
      document.getElementById('carousel-image').style.visibility = '';
    } else {
      spriteAnimStart();
    }
  });

  // Export frame button
  document.getElementById('sprite-export-frame').addEventListener('click', spriteExportFrame);
  document.getElementById('sprite-capture-frame').addEventListener('click', captureFrame);
}

function setupCarousel() {
  const overlay = document.getElementById('carousel');
  const wrapper = document.getElementById('carousel-image-wrapper');
  const img = document.getElementById('carousel-image');
  const resetBtn = document.getElementById('carousel-reset');

  function computeBase() {
    const wW = wrapper.clientWidth;
    const wH = wrapper.clientHeight;
    const nW = img.naturalWidth || 1;
    const nH = img.naturalHeight || 1;
    const fitScale = Math.min(wW / nW, wH / nH);
    carousel.baseW = nW * fitScale;
    carousel.baseH = nH * fitScale;
    img.style.width = carousel.baseW + 'px';
    img.style.height = carousel.baseH + 'px';
  }

  function centerImage() {
    carousel.panX = (wrapper.clientWidth - carousel.baseW * carousel.zoom) / 2;
    carousel.panY = (wrapper.clientHeight - carousel.baseH * carousel.zoom) / 2;
  }

  function resetView() {
    carousel.zoom = 1;
    centerImage();
    applyTransform();
  }

  function applyTransform() {
    img.style.transform = `translate(${carousel.panX}px, ${carousel.panY}px) scale(${carousel.zoom})`;
    const isZoomed = carousel.zoom > 1;
    wrapper.classList.toggle('zoomed-in', isZoomed && !carousel.isPanning);
    wrapper.classList.toggle('panning', carousel.isPanning);
    drawGridOverlay();
    drawRegionOverlay();
  }

  img.addEventListener('load', () => {
    computeBase();
    const saved = carousel.viewStates.get(carousel.currentIndex);
    if (saved) {
      carousel.zoom = saved.zoom;
      carousel.panX = saved.panX;
      carousel.panY = saved.panY;
      applyTransform();
    } else {
      resetView();
    }
  });

  // Click to zoom
  wrapper.addEventListener('click', (e) => {
    if (regionSelect.enabled) return;
    if (carousel.didDrag) { carousel.didDrag = false; return; }
    if (!carousel.baseW) return;

    const rect = wrapper.getBoundingClientRect();
    const cx = e.clientX - rect.left;
    const cy = e.clientY - rect.top;
    const wcx = rect.width / 2;
    const wcy = rect.height / 2;

    if (carousel.zoom <= 1) {
      const nz = 3;
      const ix = (cx - carousel.panX) / carousel.zoom;
      const iy = (cy - carousel.panY) / carousel.zoom;
      carousel.panX = wcx - ix * nz;
      carousel.panY = wcy - iy * nz;
      carousel.zoom = nz;
    } else {
      carousel.zoom = 1;
      centerImage();
    }
    applyTransform();
  });

  // Scroll wheel zoom (also works during region select)
  wrapper.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (!carousel.baseW) return;
    const rect = wrapper.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const oldZoom = carousel.zoom;
    const factor = e.deltaY > 0 ? 1 / 1.08 : 1.08;
    carousel.zoom = Math.max(1, Math.min(40, carousel.zoom * factor));
    if (carousel.zoom <= 1) {
      carousel.zoom = 1;
      centerImage();
    } else {
      const ix = (mx - carousel.panX) / oldZoom;
      const iy = (my - carousel.panY) / oldZoom;
      carousel.panX = mx - ix * carousel.zoom;
      carousel.panY = my - iy * carousel.zoom;
    }
    applyTransform();
  });

  // Drag to pan
  wrapper.addEventListener('mousedown', (e) => {
    if (regionSelect.enabled) return;
    if (carousel.zoom <= 1) return;
    if (e.button !== 0) return;
    e.preventDefault();
    carousel.isPanning = true;
    carousel.didDrag = false;
    carousel.panStartX = e.clientX;
    carousel.panStartY = e.clientY;
    carousel.panStartPanX = carousel.panX;
    carousel.panStartPanY = carousel.panY;
    applyTransform();
  });

  window.addEventListener('mousemove', (e) => {
    if (!carousel.isPanning) return;
    carousel.panX = carousel.panStartPanX + (e.clientX - carousel.panStartX);
    carousel.panY = carousel.panStartPanY + (e.clientY - carousel.panStartY);
    applyTransform();
  });

  window.addEventListener('mouseup', (e) => {
    if (!carousel.isPanning) return;
    const dx = Math.abs(e.clientX - carousel.panStartX);
    const dy = Math.abs(e.clientY - carousel.panStartY);
    carousel.isPanning = false;
    carousel.didDrag = dx > 3 || dy > 3;
    applyTransform();
  });

  // Buttons
  document.getElementById('carousel-close').addEventListener('click', closeCarousel);
  document.getElementById('carousel').addEventListener('click', (e) => {
    if (e.target.id === 'carousel') closeCarousel();
  });
  document.getElementById('carousel-prev').addEventListener('click', () => carouselNav(-1));
  document.getElementById('carousel-next').addEventListener('click', () => carouselNav(1));
  resetBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    carousel.didDrag = true;
    resetView();
  });

  // Copy file to clipboard
  const copyFileBtn = document.getElementById('carousel-copy-file');
  copyFileBtn.addEventListener('click', async () => {
    const filePath = carousel.items[carousel.currentIndex];
    const ok = await window.api.copyFileToClipboard(filePath);
    const orig = copyFileBtn.innerHTML;
    copyFileBtn.textContent = ok ? 'Copied!' : 'Failed';
    setTimeout(() => { copyFileBtn.innerHTML = orig; }, 1500);
  });

  // Copy path to clipboard
  const copyPathBtn = document.getElementById('carousel-copy-path');
  copyPathBtn.addEventListener('click', () => {
    const filePath = carousel.items[carousel.currentIndex];
    navigator.clipboard.writeText(filePath);
    const orig = copyPathBtn.innerHTML;
    copyPathBtn.textContent = 'Copied!';
    setTimeout(() => { copyPathBtn.innerHTML = orig; }, 1500);
  });

  // Open Folder from carousel (Electron only)
  const revealBtn = document.getElementById('carousel-reveal');
  if (!window.api.showItemInFolder) {
    revealBtn.style.display = 'none';
  }
  revealBtn.addEventListener('click', async () => {
    const filePath = carousel.items[carousel.currentIndex];
    if (window.api.showItemInFolder) {
      try {
        await window.api.showItemInFolder(filePath);
      } catch (err) {
        console.error('showItemInFolder failed:', err);
      }
    }
  });

  // Open the image currently shown in Inspect.
  const externalBtn = document.getElementById('carousel-open-external');
  externalBtn.style.display = window.api.openInExternalEditor ? '' : 'none';
  externalBtn.addEventListener('click', () => {
    openInExternalEditor(carousel.items[carousel.currentIndex]);
  });

  // Carousel background mode bar
  setupBgModeBar('carousel-bg-bar', 'carousel-image-wrapper', 'carousel-bg-input', 'carouselBgMode');

  // Expose pan for keyboard panning
  carousel.pan = (dx, dy) => {
    carousel.panX += dx;
    carousel.panY += dy;
    applyTransform();
  };

  // Expose refit for when bars change the wrapper size
  // Preserves the image point currently at viewport center
  carousel.refit = () => {
    if (!img.naturalWidth) return;
    const oldBaseW = carousel.baseW;
    const oldBaseH = carousel.baseH;
    const wW = wrapper.clientWidth;
    const wH = wrapper.clientHeight;

    if (carousel.zoom <= 1) {
      // If not zoomed, just recompute and center
      computeBase();
      centerImage();
    } else {
      // Find which image pixel is at viewport center
      const centerImgX = (wW / 2 - carousel.panX) / (oldBaseW * carousel.zoom);
      const centerImgY = (wH / 2 - carousel.panY) / (oldBaseH * carousel.zoom);

      computeBase();

      // Restore that image pixel to the new viewport center
      carousel.panX = wW / 2 - centerImgX * carousel.baseW * carousel.zoom;
      carousel.panY = wH / 2 - centerImgY * carousel.baseH * carousel.zoom;
    }
    applyTransform();
  };
}

function getThemeKey() {
  // Generate a simple key from current theme colors to identify which theme is active
  return currentTheme.bg + currentTheme.accent;
}

function getCarouselBg() {
  const saved = state.metadata?.carouselBg?.[getThemeKey()];
  return saved || currentTheme.bg;
}

function applyBgMode(wrapper, mode, customColor) {
  wrapper.classList.remove('bg-checker');
  switch (mode) {
    case 'dark':
      wrapper.style.background = currentTheme.bg;
      break;
    case 'checker':
      wrapper.style.background = '';
      wrapper.classList.add('bg-checker');
      break;
    case 'white':
      wrapper.style.background = '#ffffff';
      break;
    case 'custom':
      wrapper.style.background = customColor || '#000000';
      break;
  }
}

function setupBgModeBar(barId, wrapperId, colorInputId, persistKey) {
  const bar = document.getElementById(barId);
  const wrapper = document.getElementById(wrapperId);
  const colorInput = document.getElementById(colorInputId);

  // Restore saved mode
  const saved = state.metadata?.[persistKey]?.[getThemeKey()];
  const savedMode = saved?.mode || 'dark';
  const savedColor = saved?.color || '#000000';

  // Set initial active button
  for (const btn of bar.querySelectorAll('button')) {
    btn.classList.toggle('active', btn.dataset.bg === savedMode);
  }
  colorInput.value = savedColor;
  applyBgMode(wrapper, savedMode, savedColor);

  bar.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-bg]');
    if (!btn) return;
    const mode = btn.dataset.bg;
    for (const b of bar.querySelectorAll('button')) b.classList.remove('active');
    btn.classList.add('active');
    const color = mode === 'custom' ? colorInput.value : savedColor;
    applyBgMode(wrapper, mode, color);
    // Persist
    if (state.metadata) {
      if (!state.metadata[persistKey]) state.metadata[persistKey] = {};
      state.metadata[persistKey][getThemeKey()] = { mode, color: colorInput.value };
      scheduleSave();
    }
  });

  colorInput.addEventListener('input', (e) => {
    // Auto-switch to custom mode
    for (const b of bar.querySelectorAll('button')) {
      b.classList.toggle('active', b.dataset.bg === 'custom');
    }
    applyBgMode(wrapper, 'custom', e.target.value);
    if (state.metadata) {
      if (!state.metadata[persistKey]) state.metadata[persistKey] = {};
      state.metadata[persistKey][getThemeKey()] = { mode: 'custom', color: e.target.value };
      scheduleSave();
    }
  });

  return { restore() {
    const s = state.metadata?.[persistKey]?.[getThemeKey()];
    const m = s?.mode || 'dark';
    const c = s?.color || '#000000';
    for (const btn of bar.querySelectorAll('button')) btn.classList.toggle('active', btn.dataset.bg === m);
    colorInput.value = c;
    applyBgMode(wrapper, m, c);
  }};
}

// ===== Cell Rendering =====
function renderCell(cell, imagePath, index) {
  cell.dataset.imagePath = imagePath;
  if (state.selectedImages.has(imagePath)) cell.classList.add('selected');

  if (state.viewMode === 'list') {
    const pathEl = document.createElement('span');
    pathEl.className = 'list-path';
    setTruncatedPath(pathEl, relativePath(imagePath));
    cell.title = relativePath(imagePath);
    cell.appendChild(pathEl);
    const dimensions = state.dimensions[imagePath];
    if (dimensions) {
      const info = document.createElement('span');
      info.className = 'list-info';
      info.textContent = `${dimensions.width} × ${dimensions.height}${dimensions.fileSize ? ' · ' + Math.max(1, Math.round(dimensions.fileSize / 1024)) + ' KB' : ''}`;
      cell.appendChild(info);
    }
    const wrapper = document.createElement('div');
    wrapper.className = 'cell-image-wrapper list-thumbnail';
    const img = document.createElement('img');
    img.src = toFileUrl(imagePath);
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = '';
    wrapper.appendChild(img);
    cell.appendChild(wrapper);
    return;
  }

  const tags = getTagsForImage(imagePath);

  const wrapper = document.createElement('div');
  wrapper.className = 'cell-image-wrapper';
  const img = document.createElement('img');
  img.src = toFileUrl(imagePath);
  img.loading = 'lazy';
  img.decoding = 'async';
  img.alt = basename(imagePath);
  wrapper.appendChild(img);
  cell.appendChild(wrapper);

  const nameEl = document.createElement('div');
  nameEl.className = 'cell-filename';
  setTruncatedPath(nameEl, relativePath(imagePath));
  nameEl.title = relativePath(imagePath);
  cell.appendChild(nameEl);

  if (tags.length > 0) {
    const dots = document.createElement('div');
    dots.className = 'cell-tag-dots';
    for (const tag of tags.slice(0, 5)) {
      const dot = document.createElement('span');
      dot.className = 'cell-tag-dot';
      dot.style.background = tagColor(tag);
      dot.title = tag;
      dots.appendChild(dot);
    }
    cell.appendChild(dots);
  }
}

// ===== Detail Panel Width =====
const DETAIL_DEFAULT_WIDTH = 340;
const GRID_MIN_WIDTH = 240;

function setupDetailResize() {
  const panel = document.getElementById('detail-panel');
  const handle = document.getElementById('detail-resize-handle');
  const main = document.getElementById('main');
  const sidebar = document.getElementById('sidebar');
  const savedWidth = Number(state.metadata.detailPanelWidth);
  let preferredWidth = Number.isFinite(savedWidth) && savedWidth >= DETAIL_DEFAULT_WIDTH
    ? savedWidth : DETAIL_DEFAULT_WIDTH;
  let startX = 0;
  let startWidth = 0;

  function maximumWidth() {
    return Math.max(0, main.clientWidth - sidebar.getBoundingClientRect().width - GRID_MIN_WIDTH);
  }

  function applyWidth() {
    const maximum = maximumWidth();
    const width = Math.min(Math.max(DETAIL_DEFAULT_WIDTH, preferredWidth), maximum);
    panel.style.setProperty('--detail-width', `${width}px`);
    handle.setAttribute('aria-valuemin', String(Math.min(DETAIL_DEFAULT_WIDTH, maximum)));
    handle.setAttribute('aria-valuemax', String(maximum));
    handle.setAttribute('aria-valuenow', String(Math.round(width)));
  }

  function saveWidth() {
    state.metadata.detailPanelWidth = preferredWidth;
    scheduleSave();
  }

  handle.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    startX = event.clientX;
    startWidth = panel.getBoundingClientRect().width;
    panel.classList.add('resizing');
  });
  handle.addEventListener('pointermove', (event) => {
    if (!handle.hasPointerCapture(event.pointerId)) return;
    preferredWidth = Math.max(DETAIL_DEFAULT_WIDTH, Math.min(maximumWidth(), startWidth + startX - event.clientX));
    applyWidth();
  });
  handle.addEventListener('pointerup', (event) => {
    if (!handle.hasPointerCapture(event.pointerId)) return;
    handle.releasePointerCapture(event.pointerId);
    panel.classList.remove('resizing');
    saveWidth();
  });
  handle.addEventListener('pointercancel', () => panel.classList.remove('resizing'));
  handle.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    event.stopPropagation();
    preferredWidth = Math.max(DETAIL_DEFAULT_WIDTH, Math.min(maximumWidth(),
      panel.getBoundingClientRect().width + (event.key === 'ArrowLeft' ? 20 : -20)));
    applyWidth();
    saveWidth();
  });
  window.addEventListener('resize', applyWidth);
  applyWidth();
}

// ===== Zoom & Pan on Detail Image =====
function setupDetailZoom() {
  const wrapper = document.getElementById('detail-image-wrapper');
  const img = document.getElementById('detail-image');
  const resetBtn = document.getElementById('btn-reset-view');

  // panX/panY = position of image top-left in wrapper-space
  // zoom = scale multiplier on the base (fit-to-wrapper) size
  // baseW/baseH = image display size at zoom=1
  let zoom = 1;
  let panX = 0;
  let panY = 0;
  let baseW = 0;
  let baseH = 0;
  let isPanning = false;
  let didDrag = false;
  let panStartX = 0;
  let panStartY = 0;
  let panStartPanX = 0;
  let panStartPanY = 0;

  function computeBase() {
    const wW = wrapper.clientWidth;
    const wH = wrapper.clientHeight;
    const nW = img.naturalWidth || 1;
    const nH = img.naturalHeight || 1;
    const fitScale = Math.min(wW / nW, wH / nH);
    baseW = nW * fitScale;
    baseH = nH * fitScale;
    // Set the image element to its base display size so scale(1) = fit
    img.style.width = baseW + 'px';
    img.style.height = baseH + 'px';
  }

  function resetView() {
    zoom = 1;
    state.zoomLevel = 1;
    centerImage();
    applyTransform();
  }

  function centerImage() {
    panX = (wrapper.clientWidth - baseW * zoom) / 2;
    panY = (wrapper.clientHeight - baseH * zoom) / 2;
  }

  function applyTransform() {
    img.style.transform = `translate(${panX}px, ${panY}px) scale(${zoom})`;
    const isZoomed = zoom > 1;
    wrapper.classList.toggle('zoomed-in', isZoomed && !isPanning);
    wrapper.classList.toggle('panning', isPanning);
  }

  // Refit the image when a selection loads or the detail panel changes width.
  img.addEventListener('load', () => {
    computeBase();
    resetView();
  });
  new ResizeObserver(() => {
    if (img.naturalWidth && wrapper.clientWidth && wrapper.clientHeight) {
      computeBase();
      resetView();
    }
  }).observe(wrapper);

  // Click to zoom centered on click point (or zoom out)
  wrapper.addEventListener('click', (e) => {
    if (didDrag) { didDrag = false; return; }
    if (!baseW) return;

    const rect = wrapper.getBoundingClientRect();
    const clickX = e.clientX - rect.left;
    const clickY = e.clientY - rect.top;
    const wcx = rect.width / 2;
    const wcy = rect.height / 2;

    if (zoom <= 1) {
      const newZoom = 3;
      // Find what image-base-coord is under the click
      const imgX = (clickX - panX) / zoom;
      const imgY = (clickY - panY) / zoom;
      // Position so that coord is at wrapper center
      panX = wcx - imgX * newZoom;
      panY = wcy - imgY * newZoom;
      zoom = newZoom;
    } else {
      zoom = 1;
      centerImage();
    }

    state.zoomLevel = zoom;
    applyTransform();
  });

  // Scroll wheel: multiplicative zoom anchored to cursor
  wrapper.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (!baseW) return;

    const rect = wrapper.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;

    const oldZoom = zoom;
    // ~8% per tick — smooth and precise
    const factor = e.deltaY > 0 ? 1 / 1.08 : 1.08;
    zoom = Math.max(1, Math.min(40, zoom * factor));

    if (zoom <= 1) {
      zoom = 1;
      centerImage();
    } else {
      // Keep the image point under the cursor stationary
      const imgX = (mx - panX) / oldZoom;
      const imgY = (my - panY) / oldZoom;
      panX = mx - imgX * zoom;
      panY = my - imgY * zoom;
    }

    state.zoomLevel = zoom;
    applyTransform();
  });

  // Drag to pan
  wrapper.addEventListener('mousedown', (e) => {
    if (zoom <= 1) return;
    if (e.button !== 0) return;
    e.preventDefault();
    isPanning = true;
    didDrag = false;
    panStartX = e.clientX;
    panStartY = e.clientY;
    panStartPanX = panX;
    panStartPanY = panY;
    applyTransform();
  });

  window.addEventListener('mousemove', (e) => {
    if (!isPanning) return;
    panX = panStartPanX + (e.clientX - panStartX);
    panY = panStartPanY + (e.clientY - panStartY);
    applyTransform();
  });

  window.addEventListener('mouseup', (e) => {
    if (!isPanning) return;
    const dx = Math.abs(e.clientX - panStartX);
    const dy = Math.abs(e.clientY - panStartY);
    isPanning = false;
    didDrag = dx > 3 || dy > 3;
    applyTransform();
  });

  // Reset button
  resetBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    didDrag = true; // prevent the click from also triggering zoom
    resetView();
  });

  // Expose for showDetail
  window._resetDetailView = resetView;
  window._recomputeDetailBase = () => {
    if (img.naturalWidth) { computeBase(); resetView(); }
  };
}

// ===== Theme System =====
const defaultTheme = {
  bg: '#0d1117',
  surface: '#161b22',
  card: '#21262d',
  border: '#30363d',
  accent: '#58a6ff',
  accentHover: '#79c0ff',
  text: '#e6edf3',
  muted: '#8b949e',
  green: '#3fb950',
  orange: '#d29922',
  red: '#f85149',
};

const themeLabels = {
  bg: 'App Background',
  surface: 'Surface',
  card: 'Card / Panel',
  border: 'Border',
  accent: 'Accent',
  accentHover: 'Accent Hover',
  text: 'Text',
  muted: 'Muted Text',
  green: 'Success',
  orange: 'Warning',
  red: 'Error',
};

const themeGroups = [
  { label: 'Backgrounds', keys: ['bg', 'surface', 'card'] },
  { label: 'Text', keys: ['text', 'muted'] },
  { label: 'Borders', keys: ['border'] },
  { label: 'Accent', keys: ['accent', 'accentHover'] },
  { label: 'Status', keys: ['green', 'orange', 'red'] },
];

const builtInThemes = {
  'Dark (Default)': { ...defaultTheme },
  'Light': {
    bg: '#f0f0f0', surface: '#ffffff', card: '#f5f5f5', border: '#d4d4d4',
    accent: '#1971c2', accentHover: '#1864ab', text: '#1a1a1a', muted: '#6b6b6b',
    green: '#2b8a3e', orange: '#e67700', red: '#c92a2a',
  },
  'Game Boy': {
    bg: '#0f380f', surface: '#306230', card: '#8bac0f', border: '#0f380f',
    accent: '#9bbc0f', accentHover: '#9bbc0f', text: '#9bbc0f', muted: '#8bac0f',
    green: '#9bbc0f', orange: '#8bac0f', red: '#306230',
  },
  'Pip-Boy': {
    bg: '#0a0a0a', surface: '#0f1a10', card: '#162416', border: '#1a3a1a',
    accent: '#14fe83', accentHover: '#17ff90', text: '#14fe83', muted: '#0eb85e',
    green: '#14fe83', orange: '#b8e600', red: '#fe4a14',
  },
  'Virtual Boy': {
    bg: '#000000', surface: '#1a0000', card: '#330000', border: '#4d0000',
    accent: '#ff0000', accentHover: '#ff3333', text: '#ff0000', muted: '#aa0000',
    green: '#ff0000', orange: '#cc0000', red: '#ff3333',
  },
  'C64': {
    bg: '#40318d', surface: '#3b2d82', card: '#4a3a9a', border: '#6c5eb5',
    accent: '#a59dff', accentHover: '#b8b2ff', text: '#a59dff', muted: '#7b72d5',
    green: '#6ec56e', orange: '#c5c56e', red: '#c56e6e',
  },
  'SNES RPG': {
    bg: '#000033', surface: '#0a0a5c', card: '#14148a', border: '#2828a8',
    accent: '#e8a030', accentHover: '#f0b848', text: '#ffffff', muted: '#9090d0',
    green: '#50e850', orange: '#e8a030', red: '#e83030',
  },
  'NES': {
    bg: '#bcbcbc', surface: '#d4d4d4', card: '#e8e8e8', border: '#9c9c9c',
    accent: '#cc0000', accentHover: '#e01010', text: '#000000', muted: '#4c4c4c',
    green: '#00a800', orange: '#f8a000', red: '#cc0000',
  },
};

const themeCssMap = {
  bg: '--bg', surface: '--surface', card: '--card', border: '--border',
  accent: '--accent', accentHover: '--accent-hover', text: '--text', muted: '--muted',
  green: '--green', orange: '--orange', red: '--red',
};

let currentTheme = { ...defaultTheme };

function applyTheme(colors) {
  const root = document.documentElement;
  for (const [key, cssVar] of Object.entries(themeCssMap)) {
    root.style.setProperty(cssVar, colors[key]);
  }
  currentTheme = { ...colors };
}

function saveThemeToMetadata() {
  if (state.metadata) {
    state.metadata.theme = { ...currentTheme };
    scheduleSave();
  }
}

function showSettingsModal() {
  document.getElementById('settings-modal').classList.remove('hidden');
  // Reset to theme tab
  document.querySelectorAll('.settings-nav-item').forEach(i => i.classList.toggle('active', i.dataset.section === 'theme'));
  document.querySelectorAll('.settings-section').forEach(s => s.classList.add('hidden'));
  document.getElementById('settings-theme').classList.remove('hidden');
  renderSettingsTheme();
}

function hideSettingsModal() {
  document.getElementById('settings-modal').classList.add('hidden');
}

function renderSettingsTheme() {
  // Presets
  const presetsEl = document.getElementById('theme-presets');
  presetsEl.innerHTML = '';
  for (const [name, colors] of Object.entries(builtInThemes)) {
    const isActive = Object.keys(colors).every(k => currentTheme[k] === colors[k]);
    const btn = document.createElement('button');
    btn.className = 'preset-btn' + (isActive ? ' active' : '');
    btn.innerHTML = `
      <span class="preset-swatches">
        <span class="preset-swatch" style="background:${colors.bg}"></span>
        <span class="preset-swatch" style="background:${colors.surface}"></span>
        <span class="preset-swatch" style="background:${colors.accent}"></span>
        <span class="preset-swatch" style="background:${colors.text}"></span>
      </span>
      <span class="preset-name">${escHtml(name)}</span>
    `;
    btn.addEventListener('click', () => {
      applyTheme(colors);
      saveThemeToMetadata();
      renderSettingsTheme();
    });
    presetsEl.appendChild(btn);
  }

  // Saved themes
  const savedList = document.getElementById('theme-saved-list');
  const savedThemes = state.metadata?.savedThemes || {};
  const names = Object.keys(savedThemes);
  if (names.length === 0) {
    savedList.innerHTML = '<div class="empty-hint">No saved themes yet</div>';
  } else {
    savedList.innerHTML = '';
    for (const name of names) {
      const isActive = Object.keys(savedThemes[name]).every(k => currentTheme[k] === savedThemes[name][k]);
      const item = document.createElement('div');
      item.className = 'saved-theme-item' + (isActive ? ' active' : '');
      item.innerHTML = `
        <button class="saved-theme-name">${escHtml(name)}</button>
        <button class="saved-theme-delete" title="Delete">&times;</button>
      `;
      item.querySelector('.saved-theme-name').addEventListener('click', () => {
        applyTheme(savedThemes[name]);
        saveThemeToMetadata();
        renderSettingsTheme();
      });
      item.querySelector('.saved-theme-delete').addEventListener('click', () => {
        if (confirm(`Delete saved theme "${name}"?`)) {
          delete state.metadata.savedThemes[name];
          scheduleSave();
          renderSettingsTheme();
        }
      });
      savedList.appendChild(item);
    }
  }

  // Color pickers
  const groupsEl = document.getElementById('theme-color-groups');
  groupsEl.innerHTML = '';
  for (const group of themeGroups) {
    const div = document.createElement('div');
    div.className = 'color-group';
    div.innerHTML = `<div class="color-group-label">${escHtml(group.label)}</div>`;
    for (const key of group.keys) {
      const row = document.createElement('label');
      row.className = 'color-row';
      row.innerHTML = `
        <span class="color-label">${escHtml(themeLabels[key])}</span>
        <span class="color-value">${currentTheme[key]}</span>
        <input type="color" class="color-input" value="${currentTheme[key]}" data-key="${key}" />
      `;
      row.querySelector('.color-input').addEventListener('input', (e) => {
        const k = e.target.dataset.key;
        currentTheme[k] = e.target.value;
        applyTheme(currentTheme);
        saveThemeToMetadata();
        row.querySelector('.color-value').textContent = e.target.value;
      });
      div.appendChild(row);
    }
    groupsEl.appendChild(div);
  }
}

function setupSettings() {
  document.getElementById('btn-settings').addEventListener('click', showSettingsModal);
  document.querySelector('#settings-modal .modal-backdrop').addEventListener('click', hideSettingsModal);
  document.querySelector('#settings-modal .modal-close').addEventListener('click', hideSettingsModal);

  // Save current
  document.getElementById('theme-save-btn').addEventListener('click', () => {
    const name = prompt('Enter a name for this theme:');
    if (!name?.trim()) return;
    if (!state.metadata.savedThemes) state.metadata.savedThemes = {};
    state.metadata.savedThemes[name.trim()] = { ...currentTheme };
    scheduleSave();
    renderSettingsTheme();
  });

  // Reset
  document.getElementById('theme-reset-btn').addEventListener('click', () => {
    applyTheme(defaultTheme);
    saveThemeToMetadata();
    renderSettingsTheme();
  });

  // Copy as JSON
  document.getElementById('theme-copy-btn').addEventListener('click', () => {
    navigator.clipboard.writeText(JSON.stringify(currentTheme, null, 2));
    const btn = document.getElementById('theme-copy-btn');
    const orig = btn.textContent;
    btn.textContent = 'Copied!';
    setTimeout(() => { btn.textContent = orig; }, 1500);
  });

  // Export
  document.getElementById('theme-export-btn').addEventListener('click', () => {
    const data = JSON.stringify(state.metadata.savedThemes || {}, null, 2);
    const blob = new Blob([data], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'pixel-browser-themes.json';
    a.click();
    URL.revokeObjectURL(url);
  });

  // Import
  const fileInput = document.getElementById('theme-import-file');
  document.getElementById('theme-import-btn').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const feedback = document.getElementById('theme-import-feedback');
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      if (!state.metadata.savedThemes) state.metadata.savedThemes = {};
      let count = 0;
      for (const [name, colors] of Object.entries(parsed)) {
        if (colors && typeof colors === 'object') {
          state.metadata.savedThemes[name] = colors;
          count++;
        }
      }
      scheduleSave();
      feedback.textContent = `Imported ${count} theme${count !== 1 ? 's' : ''}`;
      feedback.classList.remove('hidden');
      renderSettingsTheme();
      setTimeout(() => feedback.classList.add('hidden'), 2000);
    } catch {
      feedback.textContent = 'Invalid JSON file';
      feedback.classList.remove('hidden');
      setTimeout(() => feedback.classList.add('hidden'), 2000);
    }
    fileInput.value = '';
  });

  // Nav items (for future categories)
  // Nav switching
  document.querySelectorAll('.settings-nav-item').forEach(item => {
    item.addEventListener('click', () => {
      document.querySelectorAll('.settings-nav-item').forEach(i => i.classList.remove('active'));
      item.classList.add('active');
      document.querySelectorAll('.settings-section').forEach(s => s.classList.add('hidden'));
      const section = item.dataset.section;
      document.getElementById('settings-' + section).classList.remove('hidden');
      if (section === 'configs') renderConfigsUI();
      if (section === 'general') renderGeneralSettings();
    });
  });

  // General settings
  function renderGeneralSettings() {
    const ftInput = document.getElementById('settings-frame-time');
    ftInput.value = state.metadata?.defaultFrameTime || 200;
    document.getElementById('settings-external-editor-group').style.display = window.api.chooseExternalEditor ? '' : 'none';
    refreshExternalEditor();
  }
  document.getElementById('settings-frame-time').addEventListener('change', (e) => {
    const val = Math.max(16, Math.min(2000, parseInt(e.target.value) || 200));
    e.target.value = val;
    state.metadata.defaultFrameTime = val;
    scheduleSave();
  });

  document.getElementById('settings-external-editor-choose').addEventListener('click', async () => {
    if (!window.api.chooseExternalEditor) return;
    const chosen = await window.api.chooseExternalEditor();
    if (!chosen) return;
    state.metadata.externalEditor = chosen;
    scheduleSave();
    refreshExternalEditor();
  });
  document.getElementById('settings-external-editor-reset').addEventListener('click', () => {
    delete state.metadata.externalEditor;
    scheduleSave();
    refreshExternalEditor();
  });

  // Config management
  document.getElementById('config-save-as').addEventListener('click', () => {
    const name = prompt('Name for new configuration:');
    if (!name?.trim()) return;
    const trimmed = name.trim();
    if (!state.metadata.configs) state.metadata.configs = {};
    // Clone the active config
    state.metadata.configs[trimmed] = JSON.parse(JSON.stringify(activeConfig()));
    state.metadata.activeConfig = trimmed;
    scheduleSave();
    renderConfigsUI();
    invalidateVisibleCache();
    updateGrid();
  });

  document.getElementById('config-export').addEventListener('click', () => {
    const name = state.metadata.activeConfig || 'Default';
    const data = JSON.stringify(activeConfig(), null, 2);
    const blob = new Blob([data], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${name}.pixol-browser.json`;
    a.click();
    URL.revokeObjectURL(url);
  });

  const configFileInput = document.getElementById('config-import-file');
  document.getElementById('config-import').addEventListener('click', () => configFileInput.click());
  configFileInput.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const feedback = document.getElementById('config-feedback');
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      // Derive name from filename: "Foo.pixol-browser.json" -> "Foo"
      let name = file.name.replace(/\.pixol-browser\.json$/, '').replace(/\.json$/, '');
      if (!name) name = 'Imported';
      if (!state.metadata.configs) state.metadata.configs = {};
      state.metadata.configs[name] = {
        autoTagRules: parsed.autoTagRules || [],
        excludePatterns: parsed.excludePatterns || [],
        excludedFiles: parsed.excludedFiles || [],
        tags: parsed.tags || {},
      };
      state.metadata.activeConfig = name;
      scheduleSave();
      invalidateVisibleCache();
      updateGrid();
      renderConfigsUI();
      feedback.textContent = `Imported "${name}"`;
      feedback.classList.remove('hidden');
      setTimeout(() => feedback.classList.add('hidden'), 2000);
    } catch {
      feedback.textContent = 'Invalid JSON file';
      feedback.classList.remove('hidden');
      setTimeout(() => feedback.classList.add('hidden'), 2000);
    }
    configFileInput.value = '';
  });
}

function renderConfigsUI() {
  const activeName = state.metadata.activeConfig || 'Default';
  document.getElementById('config-active-name').textContent = activeName;

  const list = document.getElementById('config-list');
  list.innerHTML = '';
  const configs = state.metadata.configs || {};

  for (const name of Object.keys(configs)) {
    const isActive = name === activeName;
    const config = configs[name];
    const ruleCount = (config.autoTagRules || []).length;
    const tagCount = Object.keys(config.tags || {}).length;

    const item = document.createElement('div');
    item.className = 'config-item' + (isActive ? ' active' : '');
    item.innerHTML = `
      <button class="config-item-name">${escHtml(name)}</button>
      <span class="config-item-badge">${ruleCount} rules, ${tagCount} tagged</span>
      ${name !== 'Default' ? '<button class="config-item-delete" title="Delete">&times;</button>' : ''}
    `;

    item.querySelector('.config-item-name').addEventListener('click', () => {
      if (isActive) return;
      state.metadata.activeConfig = name;
      scheduleSave();
      invalidateVisibleCache();
      updateGrid();
      renderConfigsUI();
    });

    const delBtn = item.querySelector('.config-item-delete');
    if (delBtn) {
      delBtn.addEventListener('click', () => {
        if (!confirm(`Delete configuration "${name}"?`)) return;
        delete state.metadata.configs[name];
        if (activeName === name) state.metadata.activeConfig = 'Default';
        scheduleSave();
        invalidateVisibleCache();
        updateGrid();
        renderConfigsUI();
      });
    }

    list.appendChild(item);
  }
}

// ===== Drag Select =====
function setupDragSelect() {
  const container = document.getElementById('grid-container');
  const rectEl = document.getElementById('select-rect');
  let dragging = false;
  let startX = 0;
  let startY = 0;
  const THRESHOLD = 5;
  let started = false;
  let preDragSelection = new Set();

  container.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    // Don't start drag if clicking on scrollbar
    const scrollEl = container.querySelector('.virtual-grid-scroll');
    if (scrollEl && e.clientX > scrollEl.getBoundingClientRect().right - 12) return;

    dragging = true;
    started = false;
    startX = e.clientX;
    startY = e.clientY;
    // Capture existing selection for Cmd+drag additive mode
    preDragSelection = (e.metaKey || e.ctrlKey) ? new Set(state.selectedImages) : new Set();
  });

  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const dx = Math.abs(e.clientX - startX);
    const dy = Math.abs(e.clientY - startY);
    if (!started && (dx > THRESHOLD || dy > THRESHOLD)) {
      started = true;
      rectEl.classList.remove('hidden');
    }
    if (!started) return;
    e.preventDefault();

    // Draw rectangle in screen coordinates
    const left = Math.min(startX, e.clientX);
    const top = Math.min(startY, e.clientY);
    const width = Math.abs(e.clientX - startX);
    const height = Math.abs(e.clientY - startY);
    rectEl.style.left = left + 'px';
    rectEl.style.top = top + 'px';
    rectEl.style.width = width + 'px';
    rectEl.style.height = height + 'px';

    // Find intersecting cells
    const selRect = { left, top, right: left + width, bottom: top + height };
    state.selectedImages = new Set(preDragSelection);

    if (grid) {
      for (const [idx, cellEl] of grid.renderedCells) {
        const cr = cellEl.getBoundingClientRect();
        if (cr.right > selRect.left && cr.left < selRect.right &&
            cr.bottom > selRect.top && cr.top < selRect.bottom) {
          state.selectedImages.add(grid.items[idx]);
        }
      }
    }

    syncSelectionClasses();
    updateDetailPanel();
  });

  window.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    if (started) {
      started = false;
      rectEl.classList.add('hidden');
      // Suppress the click that follows so it doesn't deselect
      container.addEventListener('click', suppressOnce, { capture: true, once: true });
    }
  });

  function suppressOnce(e) {
    e.stopPropagation();
  }
}

// ===== Dimension Filter =====
function setupDimFilter() {
  const presets = document.querySelectorAll('.dim-preset');
  const minInput = document.getElementById('dim-min');
  const maxInput = document.getElementById('dim-max');
  const clearBtn = document.getElementById('dim-clear');

  presets.forEach(btn => {
    btn.addEventListener('click', () => {
      presets.forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      const min = parseInt(btn.dataset.min);
      const max = parseInt(btn.dataset.max);
      if (min === 0 && max === 999999) {
        state.dimFilter = null;
        clearBtn.classList.add('hidden');
      } else {
        state.dimFilter = { min, max };
        clearBtn.classList.remove('hidden');
      }
      minInput.value = '';
      maxInput.value = '';
      updateGrid();
    });
  });

  // Custom range: apply on Enter
  function applyCustomDim() {
    const min = parseInt(minInput.value) || 0;
    const max = parseInt(maxInput.value) || 999999;
    state.dimFilter = { min, max };
    presets.forEach(b => b.classList.remove('active'));
    clearBtn.classList.remove('hidden');
    updateGrid();
  }

  minInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') applyCustomDim(); });
  maxInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') applyCustomDim(); });

  clearBtn.addEventListener('click', () => {
    state.dimFilter = null;
    minInput.value = '';
    maxInput.value = '';
    presets.forEach(b => b.classList.remove('active'));
    document.querySelector('.dim-preset[data-min="0"][data-max="999999"]').classList.add('active');
    clearBtn.classList.add('hidden');
    updateGrid();
  });
}

function setupSort() {
  const select = document.getElementById('sort-by');
  const dirBtn = document.getElementById('sort-dir');

  select.addEventListener('change', () => {
    state.sortBy = select.value;
    updatePathHeader();
    updateGrid();
  });

  dirBtn.addEventListener('click', () => {
    state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc';
    dirBtn.textContent = state.sortDir === 'asc' ? '\u25B2' : '\u25BC';
    updatePathHeader();
    updateGrid();
  });

  document.getElementById('path-header').addEventListener('click', () => {
    state.sortDir = state.sortBy === 'path' && state.sortDir === 'asc' ? 'desc' : 'asc';
    state.sortBy = 'path';
    select.value = 'path';
    dirBtn.textContent = state.sortDir === 'asc' ? '\u25B2' : '\u25BC';
    updatePathHeader();
    updateGrid();
  });
  document.querySelectorAll('[data-view-mode]').forEach(button => button.addEventListener('click', () => {
    const mode = button.dataset.viewMode;
    if (state.viewMode === mode) return;
    state.viewMode = mode;
    state.metadata.viewMode = mode;
    scheduleSave();
    if (mode === 'list') {
      state.sortBy = 'path';
      state.sortDir = 'asc';
      select.value = 'path';
      dirBtn.textContent = '\u25B2';
    }
    grid.setMode(mode);
    updateViewModeControls();
    updatePathHeader();
    updateGrid();
  }));
}

function updatePathHeader() {
  const header = document.getElementById('path-header');
  if (!header) return;
  header.textContent = `Path ${state.sortBy === 'path' ? (state.sortDir === 'asc' ? '▲' : '▼') : ''}`;
  header.setAttribute('aria-sort', state.sortBy === 'path' ? (state.sortDir === 'asc' ? 'ascending' : 'descending') : 'none');
}

function updateViewModeControls() {
  document.querySelectorAll('[data-view-mode]').forEach(button => {
    const active = button.dataset.viewMode === state.viewMode;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
}

function updateDimFilterUI() {
  // Reset filter UI when new directory loaded
  document.querySelectorAll('.dim-preset').forEach(b => b.classList.remove('active'));
  document.querySelector('.dim-preset[data-min="0"][data-max="999999"]').classList.add('active');
  document.getElementById('dim-min').value = '';
  document.getElementById('dim-max').value = '';
  document.getElementById('dim-clear').classList.add('hidden');
}

// ===== Initialization =====
async function init() {
  // Load metadata
  state.metadata = migrateMetadata(await window.api.loadMetadata());
  state.viewMode = state.metadata.viewMode === 'list' ? 'list' : 'grid';
  if (state.viewMode === 'list') {
    state.sortBy = 'path';
    document.getElementById('sort-by').value = 'path';
  }

  // Setup grid
  grid = new VirtualGrid(document.getElementById('grid-container'), {
    cellWidth: 140,
    cellHeight: 160,
    gap: 8,
    bufferRows: 4,
    onCellRender: renderCell,
    onCellClick: (imagePath, index, event) => {
      handleCellClick(imagePath, index, event);
    },
    onCellDblClick: (imagePath, index, event) => {
      // Open carousel with selected images, starting at the double-clicked one
      const items = state.selectedImages.size > 1
        ? [...state.selectedImages]
        : [imagePath];
      const startIdx = items.indexOf(imagePath);
      openCarousel(items, startIdx >= 0 ? startIdx : 0);
    },
  });
  grid.setMode(state.viewMode);
  updateViewModeControls();
  updatePathHeader();

  galleryHoverPreview = setupGalleryHoverPreview();

  // Click on empty gallery space to deselect
  document.getElementById('grid-container').addEventListener('click', (e) => {
    if (e.target.closest('.grid-cell')) return;
    if (state.selectedImages.size > 0) {
      state.selectedImages.clear();
      state.lastClickedIndex = -1;
      syncSelectionClasses();
      updateDetailPanel();
    }
  });

  // Show empty state
  showEmptyState();

  // Setup event handlers
  setupOpenModal();

  const searchInput = document.getElementById('search-input');
  const searchClear = document.getElementById('btn-search-clear');
  function applySearchInput() {
    cancelPendingSearch();
    state.searchQuery = searchInput.value;
    if (searchInput.value.trim()) addSearchHistory(searchInput.value.trim());
    updateGrid();
  }
  searchInput.addEventListener('input', (e) => {
    searchClear.classList.toggle('hidden', !e.target.value);
    hideSearchHistory();
    cancelPendingSearch();
    searchDebounce = setTimeout(applySearchInput, SEARCH_DEBOUNCE_MS);
  });
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      hideSearchHistory();
      applySearchInput();
    } else if (e.key === 'ArrowDown' && !searchInput.value) {
      e.preventDefault();
      showSearchHistory();
    } else if (e.key === 'Escape') {
      hideSearchHistory();
    }
  });
  searchInput.addEventListener('focus', () => {
    if (!searchInput.value) showSearchHistory();
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('#search-wrapper')) hideSearchHistory();
  });
  searchClear.addEventListener('click', () => {
    cancelPendingSearch();
    searchInput.value = '';
    state.searchQuery = '';
    searchClear.classList.add('hidden');
    updateGrid();
  });

  const searchHelp = document.getElementById('search-help-modal');
  document.getElementById('btn-search-help').addEventListener('click', showSearchHelp);
  searchHelp.querySelector('.modal-backdrop').addEventListener('click', hideSearchHelp);
  searchHelp.querySelector('.modal-close').addEventListener('click', hideSearchHelp);
  searchHelp.querySelector('#search-help-rows').addEventListener('click', (e) => {
    const example = e.target.closest('[data-query]');
    if (!example) return;
    searchInput.value = example.dataset.query;
    searchClear.classList.remove('hidden');
    hideSearchHelp();
    applySearchInput();
  });

  document.getElementById('btn-rules').addEventListener('click', showRulesModal);

  // Sidebar "All" and "Untagged" clicks
  document.querySelectorAll('#tag-list > .tag-item').forEach(item => {
    item.addEventListener('click', () => {
      selectSidebarFilter(item.dataset.filter);
      activateFilter();
      updateGrid();
    });
  });

  // Left panel — inspect button
  document.getElementById('btn-inspect').addEventListener('click', () => {
    if (state.selectedImages.size > 0) {
      openCarousel([...state.selectedImages], 0);
    }
  });

  // Details panel
  document.getElementById('btn-copy-name').addEventListener('click', () => {
    if (state.selectedImages.size === 1) {
      const name = basename([...state.selectedImages][0]);
      navigator.clipboard.writeText(name);
      const btn = document.getElementById('btn-copy-name');
      btn.textContent = '\u2713';
      setTimeout(() => { btn.textContent = '\u2388'; }, 1200);
    }
  });

  document.getElementById('btn-copy-path').addEventListener('click', () => {
    if (state.selectedImages.size === 1) {
      const path = [...state.selectedImages][0];
      navigator.clipboard.writeText(path);
      const btn = document.getElementById('btn-copy-path');
      const orig = btn.innerHTML;
      btn.textContent = '\u2713';
      setTimeout(() => { btn.innerHTML = orig; }, 1200);
    }
  });

  // Hide Open Folder button in web version (redundant with Copy Path)
  if (!window.api.showItemInFolder) {
    document.getElementById('btn-reveal').style.display = 'none';
  }
  document.getElementById('btn-reveal').addEventListener('click', async () => {
    if (state.selectedImages.size === 1 && window.api.showItemInFolder) {
      const filePath = [...state.selectedImages][0];
      try {
        await window.api.showItemInFolder(filePath);
      } catch (err) {
        console.error('showItemInFolder failed:', err);
      }
    }
  });

  document.getElementById('btn-open-external').addEventListener('click', () => {
    if (state.selectedImages.size === 1) {
      openInExternalEditor([...state.selectedImages][0]);
    }
  });

  document.getElementById('btn-exclude').addEventListener('click', () => {
    const count = state.selectedImages.size;
    if (count === 0) return;
    const msg = count === 1
      ? 'Exclude this image from the gallery?\n\nYou can undo this by editing your rules.'
      : `Exclude ${count} images from the gallery?\n\nYou can undo this by editing your rules.`;
    if (!confirm(msg)) return;
    if (!activeConfig().excludedFiles) activeConfig().excludedFiles = [];
    for (const img of state.selectedImages) {
      activeConfig().excludedFiles.push(img);
    }
    invalidateVisibleCache();
    scheduleSave();
    hideDetail();
    updateGrid();
  });

  setupTagAutocomplete();
  setupDetailResize();
  setupDetailZoom();
  setupBgModeBar('detail-bg-bar', 'detail-image-wrapper', 'detail-bg-color', 'detailBgMode');
  setupCarousel();
  setupSpriteGrid();
  setupRegionSelect();
  setupTilePreview();
  setupSettings();
  setupDragSelect();
  setupDimFilter();
  setupSort();
  setupRecentImages();
  setupQuickOpen();
  setupFastTooltips();
  setupComposer();
  document.getElementById('btn-save-view').addEventListener('click', saveCurrentView);

  // Apply saved theme
  if (state.metadata.theme) {
    applyTheme({ ...defaultTheme, ...state.metadata.theme });
  }

  // Rules modal
  document.querySelector('#rules-modal .modal-backdrop').addEventListener('click', hideRulesModal);
  document.querySelector('#rules-modal .modal-close').addEventListener('click', hideRulesModal);
  document.getElementById('btn-cancel-rules').addEventListener('click', hideRulesModal);

  document.getElementById('btn-add-rule').addEventListener('click', () => {
    collectRulesFromModal();
    activeConfig().autoTagRules.push({ pattern: '', tags: [] });
    renderRulesModal();
  });

  document.getElementById('btn-add-exclude').addEventListener('click', () => {
    collectRulesFromModal();
    if (!activeConfig().excludePatterns) activeConfig().excludePatterns = [];
    activeConfig().excludePatterns.push('');
    renderRulesModal();
  });

  document.getElementById('btn-apply-rules').addEventListener('click', () => {
    collectRulesFromModal();
    invalidateVisibleCache();
    scheduleSave();
    hideRulesModal();
    updateGrid();
  });

  // Keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    const inInput = document.activeElement?.tagName === 'INPUT' || document.activeElement?.tagName === 'TEXTAREA';

    // Quick-open takes highest priority
    if (!document.getElementById('quick-open').classList.contains('hidden')) {
      return; // Quick-open input handles its own keys
    }

    // Carousel keys take priority when active
    if (carousel.active) {
      if (e.key === 'Escape') {
        if (spriteGrid.isolated) { spriteExitIsolation(); e.preventDefault(); return; }
        if (spriteGrid.heldFrame) {
          spriteGrid.heldFrame = false;
          document.getElementById('carousel-image').style.visibility = '';
          drawGridOverlay();
          e.preventDefault(); return;
        }
        closeCarousel(); e.preventDefault(); return;
      }
      if (spriteGrid.isolated) {
        if (e.key === 'ArrowLeft') { spriteIsolateNav(-1); e.preventDefault(); return; }
        if (e.key === 'ArrowRight') { spriteIsolateNav(1); e.preventDefault(); return; }
        return;
      }
      if (e.key === 'ArrowLeft') { carouselNav(-1); e.preventDefault(); return; }
      if (e.key === 'ArrowRight') { carouselNav(1); e.preventDefault(); return; }
      // P key: toggle animation play/pause
      if (e.key === 'p' || e.key === 'P') {
        if (spriteGrid.enabled && spriteGrid.cols * spriteGrid.rows > 1 && !inInput) {
          e.preventDefault();
          if (spriteGrid.playing) {
            spriteAnimStop();
            document.getElementById('carousel-image').style.visibility = '';
          } else {
            spriteAnimStart();
          }
          return;
        }
      }
      // WASD: pan when zoomed in
      if (carousel.zoom > 1 && !inInput) {
        const step = e.shiftKey ? 100 : 40;
        const key = e.key.toLowerCase();
        if (key === 'w') { carousel.pan(0, step); e.preventDefault(); return; }
        if (key === 's') { carousel.pan(0, -step); e.preventDefault(); return; }
        if (key === 'a') { carousel.pan(step, 0); e.preventDefault(); return; }
        if (key === 'd') { carousel.pan(-step, 0); e.preventDefault(); return; }
      }
      return;
    }

    if (e.key === 'Escape') {
      if (!searchHelp.classList.contains('hidden')) {
        hideSearchHelp();
      } else if (!document.getElementById('settings-modal').classList.contains('hidden')) {
        hideSettingsModal();
      } else if (!document.getElementById('open-modal').classList.contains('hidden')) {
        hideOpenModal();
      } else if (!document.getElementById('rules-modal').classList.contains('hidden')) {
        hideRulesModal();
      } else if (state.selectedImages.size > 0) {
        hideDetail();
      }
    }

    // Enter: open carousel with selected images
    if (e.key === 'Enter' && !inInput && state.selectedImages.size > 0) {
      e.preventDefault();
      const items = [...state.selectedImages];
      openCarousel(items, 0);
    }

    // Cmd/Ctrl+P: quick-open
    if ((e.metaKey || e.ctrlKey) && e.key === 'p') {
      e.preventDefault();
      showQuickOpen();
      return;
    }

    // Cmd/Ctrl+A: select all images in gallery
    if ((e.metaKey || e.ctrlKey) && e.key === 'a') {
      if (inInput) return;
      e.preventDefault();
      state.selectedImages = new Set(state.filteredImages);
      if (state.filteredImages.length > 0) {
        state.lastClickedIndex = state.filteredImages.length - 1;
      }
      syncSelectionClasses();
      updateDetailPanel();
    }

    // Arrow key gallery navigation
    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key) && !inInput && grid && state.filteredImages.length > 0) {
      e.preventDefault();
      const cols = grid.cols || 1;
      const total = state.filteredImages.length;

      // Determine starting position
      let pos = keyNavCursor >= 0 ? keyNavCursor : state.lastClickedIndex;
      if (pos < 0 || pos >= total) {
        pos = 0;
      } else {
        switch (e.key) {
          case 'ArrowLeft':  pos = Math.max(0, pos - 1); break;
          case 'ArrowRight': pos = Math.min(total - 1, pos + 1); break;
          case 'ArrowUp':    pos = Math.max(0, pos - cols); break;
          case 'ArrowDown':  pos = Math.min(total - 1, pos + cols); break;
        }
      }

      keyNavCursor = pos;

      if (e.shiftKey) {
        // Range select from anchor to cursor
        const anchor = state.lastClickedIndex >= 0 ? state.lastClickedIndex : 0;
        state.selectedImages.clear();
        const from = Math.min(anchor, pos);
        const to = Math.max(anchor, pos);
        for (let i = from; i <= to; i++) {
          state.selectedImages.add(state.filteredImages[i]);
        }
      } else {
        state.selectedImages.clear();
        state.selectedImages.add(state.filteredImages[pos]);
        state.lastClickedIndex = pos;
      }

      grid.scrollToIndex(pos);
      syncSelectionClasses();
      updateDetailPanel();
    }
  });

  // Scan progress
  window.api.onScanProgress((count) => {
    document.getElementById('scan-text').textContent = `Scanning... ${count.toLocaleString()} files found`;
  });

  // Auto-load last directory
  if (state.metadata.lastDirectory) {
    const recursive = state.metadata.lastRecursive !== false;
    await scanDirectory(state.metadata.lastDirectory, recursive);
  }
}

function showEmptyState() {
  const container = document.getElementById('grid-container');
  if (container.querySelector('.empty-state')) return;
  const empty = document.createElement('div');
  empty.className = 'empty-state';
  empty.innerHTML = `
    <div class="big-icon">&#128444;</div>
    <div>Click <strong>Open Folder</strong> to choose a directory</div>
  `;
  container.appendChild(empty);
}

function removeEmptyState() {
  const empty = document.querySelector('.empty-state');
  if (empty) empty.remove();
}

// ===== Open Folder Modal =====
let openModalState = { path: null, counting: false, abortId: 0 };

function showOpenModal() {
  const modal = document.getElementById('open-modal');
  modal.classList.remove('hidden');
  // Pre-fill with last directory if available
  if (state.metadata.lastDirectory) {
    openModalState.path = state.metadata.lastDirectory;
    setTruncatedPath(document.getElementById('open-path-display'), state.metadata.lastDirectory);
    document.getElementById('open-path-display').classList.add('has-path');
    document.getElementById('open-recursive').checked = state.metadata.lastRecursive !== false;
    document.getElementById('open-confirm-btn').disabled = false;
    runOpenCount();
  } else {
    openModalState.path = null;
    document.getElementById('open-path-display').textContent = 'No folder selected';
    document.getElementById('open-path-display').classList.remove('has-path');
    document.getElementById('open-confirm-btn').disabled = true;
    document.getElementById('open-preview').classList.add('hidden');
  }
  renderRecentDirs();
}

function renderRecentDirs() {
  const container = document.getElementById('recent-dirs');
  const list = document.getElementById('recent-dirs-list');
  const dirs = state.metadata.recentDirectories || [];
  if (dirs.length === 0) {
    container.classList.add('hidden');
    return;
  }
  container.classList.remove('hidden');
  list.innerHTML = '';
  for (const dir of dirs) {
    const item = document.createElement('div');
    item.className = 'recent-dir-item';
    setTruncatedPath(item, dir);
    item.title = dir;
    item.addEventListener('click', () => {
      openModalState.path = dir;
      setTruncatedPath(document.getElementById('open-path-display'), dir);
      document.getElementById('open-path-display').classList.add('has-path');
      document.getElementById('open-confirm-btn').disabled = false;
      runOpenCount();
    });
    list.appendChild(item);
  }
}

function hideOpenModal() {
  document.getElementById('open-modal').classList.add('hidden');
  openModalState.abortId++; // cancel any in-flight count
}

async function runOpenCount() {
  if (!openModalState.path) return;
  const myId = ++openModalState.abortId;
  const preview = document.getElementById('open-preview');
  const icon = document.getElementById('open-preview-icon');
  const text = document.getElementById('open-preview-text');
  const recursive = document.getElementById('open-recursive').checked;

  preview.classList.remove('hidden');
  icon.classList.remove('hidden');
  text.textContent = 'Counting images...';

  const count = await window.api.countImages(openModalState.path, recursive);
  if (myId !== openModalState.abortId) return; // stale

  icon.classList.add('hidden');
  text.textContent = `${count.toLocaleString()} image${count === 1 ? '' : 's'} found`;
}

function setupOpenModal() {
  const modal = document.getElementById('open-modal');

  document.getElementById('btn-open').addEventListener('click', showOpenModal);
  modal.querySelector('.modal-backdrop').addEventListener('click', hideOpenModal);
  modal.querySelector('.modal-close').addEventListener('click', hideOpenModal);
  document.getElementById('open-cancel-btn').addEventListener('click', hideOpenModal);

  document.getElementById('open-browse-btn').addEventListener('click', async () => {
    const dirPath = await window.api.openDirectory();
    if (!dirPath) return;
    openModalState.path = dirPath;
    setTruncatedPath(document.getElementById('open-path-display'), dirPath);
    document.getElementById('open-path-display').classList.add('has-path');
    document.getElementById('open-confirm-btn').disabled = false;
    runOpenCount();
  });

  document.getElementById('open-recursive').addEventListener('change', () => {
    runOpenCount();
  });

  document.getElementById('open-confirm-btn').addEventListener('click', async () => {
    if (!openModalState.path) return;
    const recursive = document.getElementById('open-recursive').checked;
    hideOpenModal();
    await scanDirectory(openModalState.path, recursive);
  });
}

async function scanDirectory(dirPath, recursive) {
  cancelPendingSearch();
  galleryHoverPreview?.clearCache();
  // Show scan overlay
  const overlay = document.getElementById('scan-overlay');
  const scanText = document.getElementById('scan-text');
  overlay.classList.remove('hidden');
  scanText.textContent = 'Scanning...';
  removeEmptyState();

  try {
    const files = await window.api.scanDirectory(dirPath, recursive);

    state.baseDirectory = dirPath;
    state.allImages = files.sort();
    // Build lowercase index for fast search
    lowercaseIndex = new Map();
    lowercaseBasenameIndex = new Map();
    for (const img of state.allImages) {
      lowercaseIndex.set(img, img.toLowerCase());
      lowercaseBasenameIndex.set(img, basename(img).toLowerCase());
    }
    invalidateVisibleCache();
    selectSidebarFilter('all');
    state.searchQuery = '';
    state.dimFilter = null;
    document.getElementById('search-input').value = '';

    // Read dimensions in renderer (works in both Electron and web)
    scanText.textContent = `Reading dimensions for ${files.length.toLocaleString()} images...`;
    state.dimensions = await readAllDimensions(files, (done) => {
      scanText.textContent = `Reading dimensions... ${done.toLocaleString()} / ${files.length.toLocaleString()}`;
    });

    // Update metadata
    state.metadata.lastDirectory = dirPath;
    state.metadata.lastRecursive = recursive;
    // Track recent directories (most recent first, max 10, deduplicated)
    if (!state.metadata.recentDirectories) state.metadata.recentDirectories = [];
    state.metadata.recentDirectories = [dirPath, ...state.metadata.recentDirectories.filter(d => d !== dirPath)].slice(0, 10);
    scheduleSave();

    // Activate "All" filter
    activateFilter();
    updateGrid();
    updateDimFilterUI();
    renderRecentImages();
    renderSavedSearches();

  } finally {
    overlay.classList.add('hidden');
  }

  // Check for sidecar configs in the opened directory
  checkForSidecars(dirPath);
}

async function checkForSidecars(dirPath) {
  if (!window.api.findSidecars) return;
  const sidecars = await window.api.findSidecars(dirPath);
  if (!sidecars || sidecars.length === 0) return;

  for (const sidecar of sidecars) {
    // Skip if we already have a config with this name
    if (state.metadata.configs?.[sidecar.name]) continue;

    const use = confirm(`Found configuration "${sidecar.name}" in this folder.\n\nWould you like to load it? It contains rules and tags that may help organize these images.`);
    if (!use) continue;

    const data = await window.api.readSidecar(sidecar.path || sidecar.handle);
    if (!data) continue;

    if (!state.metadata.configs) state.metadata.configs = {};
    state.metadata.configs[sidecar.name] = {
      autoTagRules: data.autoTagRules || [],
      excludePatterns: data.excludePatterns || [],
      excludedFiles: data.excludedFiles || [],
      tags: data.tags || {},
    };
    state.metadata.activeConfig = sidecar.name;
    scheduleSave();
    invalidateVisibleCache();
    updateGrid();
  }
}

// Start the app
document.addEventListener('DOMContentLoaded', init);
