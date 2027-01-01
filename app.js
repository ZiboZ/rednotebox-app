(() => {
  'use strict';

  const STORAGE_KEYS = {
    PIN_HASH: 'rnb_pin_hash_v1',
    CONFIG: 'rnb_config_v1',
    FEED: 'rnb_feed_v1',
    STATE: 'rnb_state_v1',
    PENDING_RETURN: 'rnb_pending_return_v1',
  };

  const DEFAULT_CONFIG = {
    owner: '',
    repo: '',
    branch: 'rednotebox-data',
    token: '',
    copyMode: 'all_in_one',
    reverseSaveOrder: true,
  };

  let config = loadJSON(STORAGE_KEYS.CONFIG, { ...DEFAULT_CONFIG });
  let feed = loadJSON(STORAGE_KEYS.FEED, { notes: [] });
  let state = loadJSON(STORAGE_KEYS.STATE, { updatedAt: null, notes: {} });
  let activeTab = 'draft';
  let activeBucketFilter = 'all';
  let currentNoteId = null;
  let isSyncing = false;
  let pinMode = 'unlock'; // 'set1' | 'set2' | 'unlock'
  let pinBuffer = '';
  let pinFirstEntry = '';
  let recognition = null;
  let isListening = false;
  let voiceBaseText = '';
  const objectUrlCache = new Map();

  // ---- IndexedDB for offline image caching ----
  const DB_NAME = 'rednotebox_media_db';
  const STORE_NAME = 'blobs';
  let dbPromise = null;

  function getDB() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          if (!req.result.objectStoreNames.contains(STORE_NAME)) {
            req.result.createObjectStore(STORE_NAME);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return dbPromise;
  }

  async function idbGet(key) {
    const db = await getDB();
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  }

  async function idbSet(key, blob) {
    const db = await getDB();
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(blob, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  }

  async function idbClear() {
    const db = await getDB();
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  }

  // ---- Utils ----
  function loadJSON(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? Object.assign({}, fallback, JSON.parse(raw)) : fallback;
    } catch {
      return fallback;
    }
  }

  function saveJSON(key, val) {
    try {
      localStorage.setItem(key, JSON.stringify(val));
    } catch {}
  }

  async function sha256(text) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('rnb::' + text));
    return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  function el(id) { return document.getElementById(id); }

  let toastTimer = null;
  function showToast(msg) {
    const node = el('toast');
    node.textContent = msg;
    node.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => node.classList.add('hidden'), 2400);
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    }
  }

  function formatDateShort(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    return `${mm}-${dd} ${hh}:${mi}`;
  }

  function encodePath(path) {
    return path.split('/').map(encodeURIComponent).join('/');
  }

  function utf8ToBase64(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = '';
    bytes.forEach((b) => (bin += String.fromCharCode(b)));
    return btoa(bin);
  }

  function base64ToUtf8(b64) {
    const bin = atob(b64.replace(/\s/g, ''));
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  }

  // ---- Query param bootstrap (no secrets in URL, only owner/repo/branch convenience) ----
  function applyQueryDefaults() {
    const params = new URLSearchParams(window.location.search);
    let changed = false;
    if (params.get('owner') && !config.owner) { config.owner = params.get('owner').trim(); changed = true; }
    if (params.get('repo') && !config.repo) { config.repo = params.get('repo').trim(); changed = true; }
    if (params.get('branch')) {
      if (!config.branch || config.branch === DEFAULT_CONFIG.branch) {
        config.branch = params.get('branch').trim();
        changed = true;
      }
    }
    if (changed) saveJSON(STORAGE_KEYS.CONFIG, config);
    if (window.location.search) {
      history.replaceState(null, '', window.location.pathname);
    }
  }

  // ---- Note helpers ----
  function getNoteEntry(noteId) {
    return (state.notes && state.notes[noteId]) || null;
  }

  function isPublished(noteId) {
    const e = getNoteEntry(noteId);
    return !!(e && e.status === 'published');
  }

  function isDeleted(noteId) {
    const e = getNoteEntry(noteId);
    return !!(e && e.status === 'deleted');
  }

  function effectiveBucket(note) {
    const e = getNoteEntry(note.id);
    if (e && e.bucketOverride) return e.bucketOverride;
    return note.bucket || 'pre-reviewed';
  }

  function bucketDisplayName(bucket) {
    if (bucket === 'ready' || bucket === 'approved') return '待发布';
    if (bucket === 'pending-review') return '待审核';
    return '预审';
  }

  function effectiveTitle(note) {
    const e = getNoteEntry(note.id);
    return (e && e.editedTitle != null) ? e.editedTitle : note.title;
  }

  function effectiveBody(note) {
    const e = getNoteEntry(note.id);
    return (e && e.editedBody != null) ? e.editedBody : note.body;
  }

  function effectiveTags(note) {
    const e = getNoteEntry(note.id);
    return (e && e.editedTags != null) ? e.editedTags : (note.tags || '');
  }

  function effectivePoll(note) {
    const e = getNoteEntry(note.id);
    return (e && e.editedPoll != null) ? e.editedPoll : (note.poll || '');
  }

  function effectiveFirstComment(note) {
    const e = getNoteEntry(note.id);
    return (e && e.editedFirstComment != null) ? e.editedFirstComment : (note.firstComment || '');
  }

  function hasEdits(note) {
    const e = getNoteEntry(note.id);
    if (!e) return false;
    return (e.editedTitle != null && e.editedTitle !== note.title)
      || (e.editedBody != null && e.editedBody !== note.body)
      || (e.editedTags != null && e.editedTags !== note.tags)
      || (e.editedPoll != null && e.editedPoll !== (note.poll || ''))
      || (e.editedFirstComment != null && e.editedFirstComment !== (note.firstComment || ''));
  }

  function getAiRequests(noteId) {
    const e = getNoteEntry(noteId);
    return (e && Array.isArray(e.aiRequests)) ? e.aiRequests : [];
  }

  function pendingAiRequestCount(noteId) {
    return getAiRequests(noteId).filter((r) => r.status !== 'done').length;
  }

  async function addAiRequest(noteId, text) {
    const clean = text.trim();
    if (!clean) return false;
    const existing = state.notes[noteId] || { status: 'draft' };
    const reqs = Array.isArray(existing.aiRequests) ? [...existing.aiRequests] : [];
    const now = new Date().toISOString();
    reqs.unshift({
      id: 'req_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
      text: clean,
      createdAt: now,
      status: 'pending',
      reply: '',
    });
    existing.aiRequests = reqs;
    existing.updatedAt = now;
    state.notes[noteId] = existing;
    state.updatedAt = now;
    saveJSON(STORAGE_KEYS.STATE, state);
    await pushStateSilently();
    return true;
  }

  async function deleteAiRequest(noteId, reqId) {
    const existing = state.notes[noteId];
    if (!existing || !Array.isArray(existing.aiRequests)) return;
    existing.aiRequests = existing.aiRequests.filter((r) => r.id !== reqId);
    existing.updatedAt = new Date().toISOString();
    state.notes[noteId] = existing;
    state.updatedAt = existing.updatedAt;
    saveJSON(STORAGE_KEYS.STATE, state);
    await pushStateSilently();
  }

  function mergeAiRequests(remReqs, locReqs) {
    const map = new Map();
    (Array.isArray(remReqs) ? remReqs : []).forEach((r) => { if (r && r.id) map.set(r.id, r); });
    (Array.isArray(locReqs) ? locReqs : []).forEach((r) => {
      if (!r || !r.id) return;
      const prev = map.get(r.id);
      if (!prev) {
        map.set(r.id, r);
      } else if (prev.status === 'done') {
        // 保留远端 AI 已完成状态与回复
        map.set(r.id, prev);
      } else if ((r.updatedAt || r.createdAt || '') > (prev.updatedAt || prev.createdAt || '')) {
        map.set(r.id, r);
      }
    });
    return Array.from(map.values()).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  }

  function updateNoteEdit(note, title, body, tags, poll, firstComment) {
    const existing = state.notes[note.id] || { status: 'draft' };
    existing.editedTitle = (title === note.title) ? null : title;
    existing.editedBody = (body === note.body) ? null : body;
    existing.editedTags = (tags === note.tags) ? null : tags;
    existing.editedPoll = (poll === (note.poll || '')) ? null : poll;
    existing.editedFirstComment = (firstComment === (note.firstComment || '')) ? null : firstComment;
    existing.updatedAt = new Date().toISOString();
    state.notes[note.id] = existing;
    state.updatedAt = existing.updatedAt;
    saveJSON(STORAGE_KEYS.STATE, state);
  }

  function markPublished(noteId, pub) {
    const existing = state.notes[noteId] || { status: 'draft' };
    const now = new Date().toISOString();
    existing.status = pub ? 'published' : 'draft';
    existing.publishedAt = pub ? now : null;
    if (pub) existing.deletedAt = null;
    existing.updatedAt = now;
    state.notes[noteId] = existing;
    state.updatedAt = now;
    saveJSON(STORAGE_KEYS.STATE, state);
    if (pub && localStorage.getItem(STORAGE_KEYS.PENDING_RETURN) === noteId) {
      localStorage.removeItem(STORAGE_KEYS.PENDING_RETURN);
    }
    pushStateSilently();
  }

  function promoteNoteToReady(noteId, toReady) {
    const existing = state.notes[noteId] || { status: 'draft' };
    const now = new Date().toISOString();
    existing.bucketOverride = toReady ? 'ready' : null;
    existing.promotedAt = toReady ? now : null;
    existing.updatedAt = now;
    state.notes[noteId] = existing;
    state.updatedAt = now;
    saveJSON(STORAGE_KEYS.STATE, state);
    pushStateSilently();
  }

  function markDeleted(noteId, del) {
    const existing = state.notes[noteId] || { status: 'draft' };
    const now = new Date().toISOString();
    existing.status = del ? 'deleted' : 'draft';
    existing.deletedAt = del ? now : null;
    if (del) existing.publishedAt = null;
    existing.updatedAt = now;
    state.notes[noteId] = existing;
    state.updatedAt = now;
    saveJSON(STORAGE_KEYS.STATE, state);
    if (del && localStorage.getItem(STORAGE_KEYS.PENDING_RETURN) === noteId) {
      localStorage.removeItem(STORAGE_KEYS.PENDING_RETURN);
    }
    pushStateSilently();
  }

  // ---- GitHub API ----
  function hasValidGitHubConfig() {
    return !!(config.owner && config.repo && config.branch && config.token);
  }

  async function ghRequest(path, { raw = false, method = 'GET', body = null } = {}) {
    const base = `https://api.github.com/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}/contents/${encodePath(path)}`;
    const url = method === 'GET' ? `${base}?ref=${encodeURIComponent(config.branch)}` : base;
    const headers = {
      'Accept': raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'Authorization': `Bearer ${config.token}`,
    };
    if (body) headers['Content-Type'] = 'application/json';
    const resp = await fetch(url, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
    });
    return resp;
  }

  async function fetchRemoteState() {
    const resp = await ghRequest('state.json');
    if (resp.status === 404) return { data: { updatedAt: null, notes: {} }, sha: null };
    if (!resp.ok) throw new Error(`拉取状态失败 (HTTP ${resp.status})`);
    const meta = await resp.json();
    const parsed = meta.content ? JSON.parse(base64ToUtf8(meta.content)) : { updatedAt: null, notes: {} };
    return { data: parsed, sha: meta.sha };
  }

  function mergeStates(remote, local) {
    const merged = { updatedAt: new Date().toISOString(), notes: { ...(remote.notes || {}) } };
    for (const [id, loc] of Object.entries(local.notes || {})) {
      const rem = merged.notes[id];
      if (!rem) {
        merged.notes[id] = loc;
      } else {
        const mergedReqs = mergeAiRequests(rem.aiRequests, loc.aiRequests);
        if ((loc.updatedAt || '') > (rem.updatedAt || '')) {
          merged.notes[id] = { ...loc, aiRequests: mergedReqs };
        } else {
          merged.notes[id] = { ...rem, aiRequests: mergedReqs };
        }
      }
    }
    return merged;
  }

  async function pushStateSilently() {
    if (!hasValidGitHubConfig()) return;
    try {
      const { data: remote, sha } = await fetchRemoteState();
      const merged = mergeStates(remote, state);
      state = merged;
      saveJSON(STORAGE_KEYS.STATE, state);
      const putResp = await ghRequest('state.json', {
        method: 'PUT',
        body: {
          message: 'sync(rednotebox): update mobile state',
          content: utf8ToBase64(JSON.stringify(merged, null, 2) + '\n'),
          branch: config.branch,
          ...(sha ? { sha } : {}),
        },
      });
      if (putResp.ok) {
        const now = new Date();
        el('syncStatus').textContent = `已回传 · ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
      }
    } catch {
      // Quietly keep local state; next sync will merge & push
    }
  }

  async function syncWithGitHub(showFeedback = false) {
    if (!hasValidGitHubConfig()) {
      el('setupBanner').classList.remove('hidden');
      if (showFeedback) showToast('请先在设置中填入 GitHub Token');
      return false;
    }
    if (isSyncing) return false;
    isSyncing = true;
    el('syncBtn').classList.add('spinning');
    try {
      const feedResp = await ghRequest('feed.json', { raw: true });
      if (!feedResp.ok) {
        throw new Error(`拉取 feed.json 失败 (HTTP ${feedResp.status})，请检查 Token 权限与分支名`);
      }
      const remoteFeed = await feedResp.json();
      feed = remoteFeed;
      saveJSON(STORAGE_KEYS.FEED, feed);

      const { data: remoteState, sha } = await fetchRemoteState();
      state = mergeStates(remoteState, state);
      saveJSON(STORAGE_KEYS.STATE, state);

      await ghRequest('state.json', {
        method: 'PUT',
        body: {
          message: 'sync(rednotebox): sync mobile status',
          content: utf8ToBase64(JSON.stringify(state, null, 2) + '\n'),
          branch: config.branch,
          ...(sha ? { sha } : {}),
        },
      });

      const now = new Date();
      el('syncStatus').textContent = `已同步 ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
      el('setupBanner').classList.add('hidden');
      renderList();
      if (showFeedback) showToast(`同步成功：共 ${(feed.notes || []).length} 篇笔记`);
      return true;
    } catch (err) {
      if (showFeedback) showToast(err.message || '同步失败');
      return false;
    } finally {
      isSyncing = false;
      el('syncBtn').classList.remove('spinning');
    }
  }

  async function getMediaBlob(relativePath) {
    const cacheKey = `${config.owner}/${config.repo}/${config.branch}/${relativePath}`;
    const cached = await idbGet(cacheKey);
    if (cached) return cached;
    if (!hasValidGitHubConfig()) return null;
    const resp = await ghRequest(relativePath, { raw: true });
    if (!resp.ok) return null;
    const blob = await resp.blob();
    await idbSet(cacheKey, blob);
    return blob;
  }

  async function getMediaObjectURL(relativePath) {
    if (objectUrlCache.has(relativePath)) return objectUrlCache.get(relativePath);
    const blob = await getMediaBlob(relativePath);
    if (!blob) return null;
    const url = URL.createObjectURL(blob);
    objectUrlCache.set(relativePath, url);
    return url;
  }

  // ---- PIN Lock ----
  function openLockScreen(mode) {
    pinMode = mode;
    pinBuffer = '';
    pinFirstEntry = '';
    el('lockError').textContent = '';
    updatePinDots();

    if (mode === 'set1') {
      el('lockTitle').textContent = '设置 4 位解锁密码';
      el('lockSubtitle').textContent = '保护你的私密待发笔记，仅存在本机';
      el('resetLockBtn').classList.add('hidden');
    } else if (mode === 'set2') {
      el('lockTitle').textContent = '再输一次确认密码';
      el('lockSubtitle').textContent = '请重复刚才输入的 4 位数字';
      el('resetLockBtn').classList.add('hidden');
    } else {
      el('lockTitle').textContent = '小红书发稿箱';
      el('lockSubtitle').textContent = '请输入 4 位密码解锁';
      el('resetLockBtn').classList.remove('hidden');
    }

    el('lockScreen').classList.remove('hidden');
  }

  function updatePinDots() {
    const dots = el('pinDots').querySelectorAll('span');
    dots.forEach((d, idx) => d.classList.toggle('filled', idx < pinBuffer.length));
  }

  async function handlePinDigit(key) {
    el('lockError').textContent = '';
    if (key === 'clear') {
      pinBuffer = '';
      updatePinDots();
      return;
    }
    if (key === 'del') {
      pinBuffer = pinBuffer.slice(0, -1);
      updatePinDots();
      return;
    }
    if (pinBuffer.length >= 4) return;
    pinBuffer += key;
    updatePinDots();

    if (pinBuffer.length === 4) {
      const entered = pinBuffer;
      setTimeout(async () => {
        if (pinMode === 'set1') {
          pinFirstEntry = entered;
          pinBuffer = '';
          pinMode = 'set2';
          el('lockTitle').textContent = '再输一次确认密码';
          el('lockSubtitle').textContent = '请重复刚才输入的 4 位数字';
          updatePinDots();
        } else if (pinMode === 'set2') {
          if (entered !== pinFirstEntry) {
            el('lockError').textContent = '两次密码不一致，请重新设置';
            pinBuffer = '';
            pinFirstEntry = '';
            pinMode = 'set1';
            el('lockTitle').textContent = '设置 4 位解锁密码';
            el('lockSubtitle').textContent = '请输入 4 位数字';
            updatePinDots();
            return;
          }
          const h = await sha256(entered);
          localStorage.setItem(STORAGE_KEYS.PIN_HASH, h);
          el('lockScreen').classList.add('hidden');
          enterApp();
          showToast('密码设置成功');
        } else {
          const h = await sha256(entered);
          if (h === localStorage.getItem(STORAGE_KEYS.PIN_HASH)) {
            el('lockScreen').classList.add('hidden');
            enterApp();
          } else {
            el('lockError').textContent = '密码错误，请重试';
            pinBuffer = '';
            updatePinDots();
          }
        }
      }, 120);
    }
  }

  // ---- List View ----
  function enterApp() {
    el('listView').classList.remove('hidden');
    el('detailView').classList.add('hidden');
    el('setupBanner').classList.toggle('hidden', hasValidGitHubConfig());
    renderReturnBanner();
    renderList();
    if (hasValidGitHubConfig() && (!feed.notes || feed.notes.length === 0)) {
      syncWithGitHub(false);
    }
  }

  function renderReturnBanner() {
    const pendingId = localStorage.getItem(STORAGE_KEYS.PENDING_RETURN);
    if (!pendingId || isPublished(pendingId) || isDeleted(pendingId)) {
      el('returnBanner').classList.add('hidden');
      return;
    }
    const note = (feed.notes || []).find((n) => n.id === pendingId);
    if (!note) {
      el('returnBanner').classList.add('hidden');
      return;
    }
    el('returnTitle').textContent = `✨ 刚去小红书发了《${effectiveTitle(note)}》，发出了吗？`;
    el('returnBanner').classList.remove('hidden');
  }

  function renderList() {
    const allNotes = feed.notes || [];
    const draftsAll = allNotes.filter((n) => !isPublished(n.id) && !isDeleted(n.id));
    const pubs = allNotes
      .filter((n) => isPublished(n.id) && !isDeleted(n.id))
      .sort((a, b) => ((getNoteEntry(b.id)?.publishedAt || '').localeCompare(getNoteEntry(a.id)?.publishedAt || '')));
    const deletedList = allNotes
      .filter((n) => isDeleted(n.id))
      .sort((a, b) => ((getNoteEntry(b.id)?.deletedAt || '').localeCompare(getNoteEntry(a.id)?.deletedAt || '')));

    el('draftCount').textContent = draftsAll.length;
    el('publishedCount').textContent = pubs.length;
    el('deletedCount').textContent = deletedList.length;
    el('deletedTabBtn').classList.toggle('hidden', deletedList.length === 0 && activeTab !== 'deleted');

    // Update bucket filter counts
    const readyList = draftsAll.filter((n) => {
      const b = effectiveBucket(n);
      return b === 'ready' || b === 'approved';
    });
    const pendingList = draftsAll.filter((n) => effectiveBucket(n) === 'pending-review');
    const preList = draftsAll.filter((n) => {
      const b = effectiveBucket(n);
      return b !== 'ready' && b !== 'approved' && b !== 'pending-review';
    });
    el('cntAll').textContent = draftsAll.length;
    el('cntReady').textContent = readyList.length;
    el('cntPending').textContent = pendingList.length;
    el('cntPre').textContent = preList.length;
    el('bucketFilters').classList.toggle('hidden', activeTab !== 'draft');

    let draftsFiltered = draftsAll;
    if (activeBucketFilter === 'ready') draftsFiltered = readyList;
    else if (activeBucketFilter === 'pending-review') draftsFiltered = pendingList;
    else if (activeBucketFilter === 'pre-reviewed') draftsFiltered = preList;

    const list = activeTab === 'draft' ? draftsFiltered : (activeTab === 'published' ? pubs : deletedList);
    const grid = el('noteGrid');
    grid.innerHTML = '';

    if (list.length === 0) {
      el('emptyState').classList.remove('hidden');
      if (activeTab === 'deleted') {
        el('emptyTitle').textContent = '回收站为空';
        el('emptySub').textContent = '手机删掉的待发会先暂存这里，同步电脑后自动移入废纸篓';
      } else if (activeTab === 'draft') {
        el('emptyTitle').textContent = activeBucketFilter === 'all' ? '暂无待发笔记' : `暂无「${bucketDisplayName(activeBucketFilter)}」笔记`;
        el('emptySub').textContent = hasValidGitHubConfig()
          ? '点右上角刷新同步电脑端新审好的笔记'
          : '先点右上角设置填入 GitHub Token 同步待发笔记';
      } else {
        el('emptyTitle').textContent = '还没有已发记录';
        el('emptySub').textContent = '发完一篇点一下「已发 ✅」就会自动归档到这里';
      }
      return;
    }
    el('emptyState').classList.add('hidden');

    list.forEach((note) => {
      const card = document.createElement('div');
      card.className = 'note-card';
      const coverId = `cover_${note.id}`;
      const pubTime = isPublished(note.id) ? formatDateShort(getNoteEntry(note.id)?.publishedAt) : '';
      const delTime = isDeleted(note.id) ? formatDateShort(getNoteEntry(note.id)?.deletedAt) : '';

      const effBucket = effectiveBucket(note);
      const promotedOnMobile = !!(getNoteEntry(note.id)?.bucketOverride === 'ready' && note.bucket !== 'ready');
      const stageText = promotedOnMobile ? '待发布 · 新' : bucketDisplayName(effBucket);
      const stageClass = (effBucket === 'approved') ? 'ready' : effBucket;
      const reqPending = pendingAiRequestCount(note.id);
      const canPromote = !isPublished(note.id) && !isDeleted(note.id) && effBucket !== 'ready' && effBucket !== 'approved';
      const quickBtnsHtml = isDeleted(note.id)
        ? `<div class="card-quick-actions">
             <button class="cq-btn cq-restore" data-act="restore" type="button">↩ 恢复待发</button>
           </div>`
        : (!isPublished(note.id)
          ? `<div class="card-quick-actions">
               ${canPromote
                 ? '<button class="cq-btn cq-promote" data-act="promote" type="button">✅ 转待发布</button>'
                 : (promotedOnMobile ? '<button class="cq-btn cq-undo" data-act="undo-promote" type="button">↩ 撤回预审</button>' : '')}
               <button class="cq-btn cq-del" data-act="delete" type="button">🗑 删除</button>
             </div>`
          : '');
      card.innerHTML = `
        <div class="card-cover-wrap">
          <img id="${coverId}" class="card-cover" alt="" />
          <div class="badge-count">${note.imageCount}P</div>
          ${(!isPublished(note.id) && !isDeleted(note.id)) ? `<div class="badge-stage ${stageClass}">${stageText}</div>` : ''}
          ${reqPending > 0
            ? `<div class="badge-req">🤖 ${reqPending}条待改</div>`
            : ((!isPublished(note.id) && !isDeleted(note.id) && hasEdits(note)) ? '<div class="badge-edited">已改</div>' : '')}
          ${pubTime ? `<div class="badge-pub">已发 ${pubTime}</div>` : ''}
          ${delTime ? `<div class="badge-pub" style="background:rgba(82,82,91,0.88);">已删 ${delTime}</div>` : ''}
        </div>
        <div class="card-body">
          <div class="card-title"></div>
          ${note.collection ? `<div class="card-sub">${note.collection}</div>` : ''}
          ${quickBtnsHtml}
        </div>
      `;
      card.querySelector('.card-title').textContent = effectiveTitle(note);
      card.querySelectorAll('.cq-btn').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const act = btn.dataset.act;
          if (act === 'promote') {
            promoteNoteToReady(note.id, true);
            renderList();
            showToast('✅ 已转为「待发布」');
          } else if (act === 'undo-promote') {
            promoteNoteToReady(note.id, false);
            renderList();
            showToast('↩ 已撤回原预审状态');
          } else if (act === 'delete') {
            const t = effectiveTitle(note);
            if (!confirm(`确认删除待发《${t}》吗？\n同步电脑后将安全移入废纸篓（同步前可在「已删」页签撤销）。`)) return;
            markDeleted(note.id, true);
            renderList();
            showToast('🗑 已删除待发（可在「已删」恢复）');
          } else if (act === 'restore') {
            markDeleted(note.id, false);
            renderList();
            showToast('↩ 已恢复到「待发」');
          }
        });
      });
      card.addEventListener('click', () => openDetail(note.id));
      grid.appendChild(card);

      if (note.images && note.images[0]) {
        getMediaObjectURL(note.images[0]).then((url) => {
          const img = document.getElementById(coverId);
          if (img && url) img.src = url;
        });
      }
    });
  }

  // ---- Detail View ----
  function openDetail(noteId) {
    const note = (feed.notes || []).find((n) => n.id === noteId);
    if (!note) return;
    currentNoteId = noteId;

    el('listView').classList.add('hidden');
    el('detailView').classList.remove('hidden');
    window.scrollTo(0, 0);

    const title = effectiveTitle(note);
    const body = effectiveBody(note);
    const tags = effectiveTags(note);
    const poll = effectivePoll(note);
    const firstComment = effectiveFirstComment(note);

    el('titleInput').value = title;
    el('bodyInput').value = body;
    el('tagsInput').value = tags;
    el('pollInput').value = poll;
    el('firstCommentInput').value = firstComment;
    el('pollCard').classList.toggle('hidden', !poll.trim());
    el('firstCommentCard').classList.toggle('hidden', !firstComment.trim());
    updateCounters();

    if (note.collection) {
      el('collectionChip').textContent = `合集：${note.collection}`;
      el('collectionChip').classList.remove('hidden');
    } else {
      el('collectionChip').classList.add('hidden');
    }

    el('saveImagesBtn').textContent = `① 存全部图 (${note.imageCount}张)`;
    el('aiReqInput').value = '';
    stopVoiceInput();
    renderAiRequestList();
    updateDetailPublishToggle();

    // Render slide carousel
    const carousel = el('slideCarousel');
    carousel.innerHTML = '';
    el('slideCounter').textContent = `1 / ${note.images.length}`;
    note.images.forEach((rel, idx) => {
      const item = document.createElement('div');
      item.className = 'slide-item';
      const img = document.createElement('img');
      img.alt = `第 ${idx + 1} 张`;
      item.appendChild(img);
      item.addEventListener('click', () => {
        if (img.src) {
          el('lightboxImg').src = img.src;
          el('lightbox').classList.remove('hidden');
        }
      });
      carousel.appendChild(item);
      getMediaObjectURL(rel).then((url) => {
        if (url) img.src = url;
      });
    });
    carousel.scrollLeft = 0;
  }

  function updateDetailPublishToggle() {
    const btn = el('detailPublishToggle');
    const pub = isPublished(currentNoteId);
    const del = isDeleted(currentNoteId);
    btn.classList.toggle('hidden', del);
    btn.textContent = pub ? '移回待发' : '已发 ✅';
    btn.classList.toggle('is-published', pub);
    updateDetailStageBar();
  }

  function updateDetailStageBar() {
    const note = (feed.notes || []).find((n) => n.id === currentNoteId);
    if (!note) return;
    const pub = isPublished(note.id);
    const del = isDeleted(note.id);
    const effBucket = effectiveBucket(note);
    const promotedOnMobile = !!(getNoteEntry(note.id)?.bucketOverride === 'ready' && note.bucket !== 'ready');

    const dot = el('detailStageDot');
    const txt = el('detailStageText');
    const promoteBtn = el('promoteReadyBtn');
    const delBtn = el('deleteDraftBtn');

    dot.className = 'stage-dot';
    if (del) {
      dot.classList.add('deleted');
      txt.textContent = '已删除（同步后移入废纸篓）';
      promoteBtn.classList.add('hidden');
      delBtn.textContent = '↩ 恢复待发';
      delBtn.classList.add('is-restore');
    } else if (pub) {
      dot.classList.add('published');
      txt.textContent = '状态：已发布';
      promoteBtn.classList.add('hidden');
      delBtn.textContent = '🗑 删除记录';
      delBtn.classList.remove('is-restore');
    } else {
      const stageCls = (effBucket === 'approved') ? 'ready' : effBucket;
      dot.classList.add(stageCls);
      txt.textContent = promotedOnMobile
        ? '状态：待发布（刚转正）'
        : `状态：${bucketDisplayName(effBucket)}`;
      if (effBucket !== 'ready' && effBucket !== 'approved') {
        promoteBtn.classList.remove('hidden', 'is-undo');
        promoteBtn.textContent = '✅ 转为待发布';
      } else if (promotedOnMobile) {
        promoteBtn.classList.remove('hidden');
        promoteBtn.classList.add('is-undo');
        promoteBtn.textContent = '↩ 撤回预审';
      } else {
        promoteBtn.classList.add('hidden');
      }
      delBtn.textContent = '🗑 删除待发';
      delBtn.classList.remove('is-restore');
    }
  }

  function renderAiRequestList() {
    if (!currentNoteId) return;
    const reqs = getAiRequests(currentNoteId);
    const pendingCnt = reqs.filter((r) => r.status !== 'done').length;
    const badge = el('aiReqCountBadge');
    badge.textContent = `${pendingCnt} 条待处理`;
    badge.classList.toggle('hidden', pendingCnt === 0);

    const listEl = el('aiReqList');
    listEl.innerHTML = '';
    reqs.forEach((r) => {
      const item = document.createElement('div');
      item.className = 'ai-req-item' + (r.status === 'done' ? ' done' : '');
      const statusLabel = r.status === 'done' ? '✅ AI 已处理' : '⏳ 待 AI 处理';
      item.innerHTML = `
        <div class="ai-req-meta">
          <span class="ai-req-status">${statusLabel} · ${formatDateShort(r.createdAt)}</span>
          <button class="ai-req-del" type="button">删除</button>
        </div>
        <div class="ai-req-text"></div>
        ${r.reply ? '<div class="ai-req-reply"></div>' : ''}
      `;
      item.querySelector('.ai-req-text').textContent = r.text || '';
      if (r.reply) {
        item.querySelector('.ai-req-reply').textContent = 'AI 回复：' + r.reply;
      }
      item.querySelector('.ai-req-del').addEventListener('click', async () => {
        await deleteAiRequest(currentNoteId, r.id);
        renderAiRequestList();
        showToast('已删除该条意见');
      });
      listEl.appendChild(item);
    });
  }

  function stopVoiceInput() {
    if (recognition) {
      try { recognition.stop(); } catch {}
      recognition = null;
    }
    isListening = false;
    const btn = el('voiceInputBtn');
    if (btn) btn.classList.remove('listening');
    const lbl = el('voiceBtnLabel');
    if (lbl) lbl.textContent = '🎙️ 语音输入';
  }

  function toggleVoiceInput() {
    if (isListening) {
      stopVoiceInput();
      return;
    }
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      el('aiReqInput').focus();
      showToast('请直接点键盘右下角「🎙️ 听写」语音输入');
      return;
    }
    try {
      const rec = new SpeechRec();
      rec.lang = 'zh-CN';
      rec.continuous = true;
      rec.interimResults = true;
      voiceBaseText = el('aiReqInput').value;
      if (voiceBaseText && !voiceBaseText.endsWith('\n') && !voiceBaseText.endsWith(' ')) {
        voiceBaseText += ' ';
      }

      rec.onstart = () => {
        isListening = true;
        el('voiceInputBtn').classList.add('listening');
        el('voiceBtnLabel').textContent = '正在听…点此停止';
      };

      rec.onresult = (event) => {
        let transcript = '';
        for (let i = 0; i < event.results.length; i++) {
          transcript += event.results[i][0].transcript;
        }
        el('aiReqInput').value = voiceBaseText + transcript;
      };

      rec.onerror = (event) => {
        stopVoiceInput();
        if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
          el('aiReqInput').focus();
          showToast('麦克风未授权，可直接点键盘右下角「🎙️ 听写」');
        } else if (event.error !== 'aborted') {
          el('aiReqInput').focus();
          showToast('语音识别暂不可用，请点键盘「🎙️ 听写」输入');
        }
      };

      rec.onend = () => {
        stopVoiceInput();
      };

      recognition = rec;
      rec.start();
    } catch {
      stopVoiceInput();
      el('aiReqInput').focus();
      showToast('请直接点键盘右下角「🎙️ 听写」语音输入');
    }
  }

  function updateCounters() {
    const tLen = el('titleInput').value.length;
    const bLen = el('bodyInput').value.length;
    const tc = el('titleCount');
    tc.textContent = `${tLen}/20`;
    tc.classList.toggle('over', tLen > 20);
    el('bodyCount').textContent = `${bLen} 字`;
  }

  function persistCurrentEdits() {
    const note = (feed.notes || []).find((n) => n.id === currentNoteId);
    if (!note) return;
    updateNoteEdit(
      note,
      el('titleInput').value,
      el('bodyInput').value,
      el('tagsInput').value,
      el('pollInput').value,
      el('firstCommentInput').value
    );
    updateCounters();
  }

  async function saveAllSlidesNativeShare() {
    const note = (feed.notes || []).find((n) => n.id === currentNoteId);
    if (!note) return;
    const btn = el('saveImagesBtn');
    btn.disabled = true;
    btn.textContent = '准备图片中…';
    try {
      const ordered = config.reverseSaveOrder ? [...note.images].reverse() : [...note.images];
      const files = [];
      for (let i = 0; i < ordered.length; i++) {
        const blob = await getMediaBlob(ordered[i]);
        if (blob) {
          const fname = `xhs_${String(i + 1).padStart(2, '0')}.jpg`;
          files.push(new File([blob], fname, { type: 'image/jpeg' }));
        }
      }
      if (files.length === 0) {
        showToast('图片还在加载，请稍后再试');
        return;
      }
      if (navigator.canShare && navigator.canShare({ files })) {
        await navigator.share({ files, title: effectiveTitle(note) });
        showToast(`选「存储 ${files.length} 张图像」后点右侧去小红书`);
      } else {
        showToast('当前浏览器不支持批量分享，请长按图片保存');
      }
    } catch (err) {
      if (err && err.name !== 'AbortError') {
        showToast('调用存图失败，请重试');
      }
    } finally {
      btn.disabled = false;
      btn.textContent = `① 存全部图 (${note.imageCount}张)`;
    }
  }

  async function copyAndGoXiaohongshu() {
    const note = (feed.notes || []).find((n) => n.id === currentNoteId);
    if (!note) return;
    persistCurrentEdits();

    const t = el('titleInput').value.trim();
    const b = el('bodyInput').value.trim();
    const tags = el('tagsInput').value.trim();

    const payload = config.copyMode === 'all_in_one'
      ? [t, b, tags].filter(Boolean).join('\n\n')
      : [b, tags].filter(Boolean).join('\n\n');

    await copyText(payload);
    localStorage.setItem(STORAGE_KEYS.PENDING_RETURN, note.id);
    showToast('已复制文案，正在拉起小红书…');

    // Sync any copy edits quietly before jumping
    pushStateSilently();

    setTimeout(() => {
      window.location.href = 'xhsdiscover://post';
    }, 220);
  }

  // ---- Settings ----
  function openSettings() {
    el('cfgOwner').value = config.owner || '';
    el('cfgRepo').value = config.repo || '';
    el('cfgBranch').value = config.branch || 'rednotebox-data';
    el('cfgToken').value = config.token || '';
    el('cfgCopyMode').value = config.copyMode || 'all_in_one';
    el('cfgReverseOrder').checked = config.reverseSaveOrder !== false;
    el('settingsFeedback').textContent = '';
    el('settingsModal').classList.remove('hidden');
  }

  // ---- Event Wiring ----
  function wireEvents() {
    el('keypad').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-key]');
      if (btn) handlePinDigit(btn.dataset.key);
    });

    el('resetLockBtn').addEventListener('click', () => {
      if (confirm('重置会清除本机保存的密码和 Token（不会影响电脑和 GitHub 里的笔记），确认吗？')) {
        localStorage.clear();
        location.reload();
      }
    });

    document.querySelectorAll('.tab-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeTab = btn.dataset.tab;
        document.querySelectorAll('.tab-pill').forEach((b) => b.classList.toggle('active', b === btn));
        renderList();
      });
    });

    document.querySelectorAll('.filter-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeBucketFilter = btn.dataset.bucket;
        document.querySelectorAll('.filter-chip').forEach((b) => b.classList.toggle('active', b === btn));
        renderList();
      });
    });

    el('syncBtn').addEventListener('click', () => syncWithGitHub(true));
    el('lockNowBtn').addEventListener('click', () => {
      el('listView').classList.add('hidden');
      el('detailView').classList.add('hidden');
      openLockScreen('unlock');
    });
    el('settingsBtn').addEventListener('click', openSettings);
    el('openSetupBtn').addEventListener('click', openSettings);

    el('closeSettingsBtn').addEventListener('click', () => el('settingsModal').classList.add('hidden'));
    el('settingsModal').addEventListener('click', (e) => {
      if (e.target === el('settingsModal')) el('settingsModal').classList.add('hidden');
    });

    el('saveSettingsBtn').addEventListener('click', async () => {
      config = {
        owner: el('cfgOwner').value.trim(),
        repo: el('cfgRepo').value.trim(),
        branch: el('cfgBranch').value.trim() || 'rednotebox-data',
        token: el('cfgToken').value.trim(),
        copyMode: el('cfgCopyMode').value,
        reverseSaveOrder: el('cfgReverseOrder').checked,
      };
      saveJSON(STORAGE_KEYS.CONFIG, config);
      el('settingsFeedback').textContent = '正在连接并双向同步…';
      const ok = await syncWithGitHub(false);
      el('settingsFeedback').textContent = ok
        ? `✅ 同步成功！已加载 ${(feed.notes || []).length} 篇笔记。`
        : '❌ 同步失败，请核对仓库名、分支和 Token 权限（Contents 读写）。';
      if (ok) {
        setTimeout(() => el('settingsModal').classList.add('hidden'), 650);
      }
    });

    el('changePinBtn').addEventListener('click', () => {
      el('settingsModal').classList.add('hidden');
      openLockScreen('set1');
    });

    const forceUpdateBtn = el('forceUpdateAppBtn');
    if (forceUpdateBtn) {
      forceUpdateBtn.addEventListener('click', async () => {
        showToast('正在拉取最新 App 版本…');
        try {
          if ('caches' in window) {
            const keys = await caches.keys();
            await Promise.all(keys.map((k) => caches.delete(k)));
          }
          if ('serviceWorker' in navigator) {
            const regs = await navigator.serviceWorker.getRegistrations();
            await Promise.all(regs.map((r) => r.unregister()));
          }
        } catch {}
        window.location.replace(`${window.location.pathname}?r=${Date.now()}`);
      });
    }

    el('clearCacheBtn').addEventListener('click', async () => {
      await idbClear();
      objectUrlCache.forEach((u) => URL.revokeObjectURL(u));
      objectUrlCache.clear();
      showToast('已清理图片缓存');
    });

    // Return Banner
    el('returnMarkPublishedBtn').addEventListener('click', () => {
      const id = localStorage.getItem(STORAGE_KEYS.PENDING_RETURN);
      if (id) {
        markPublished(id, true);
        renderReturnBanner();
        renderList();
        showToast('已归档到「已发 ✅」，电脑端将同步感知');
      }
    });
    el('returnCopyTitleBtn').addEventListener('click', async () => {
      const id = localStorage.getItem(STORAGE_KEYS.PENDING_RETURN);
      const note = (feed.notes || []).find((n) => n.id === id);
      if (note) {
        await copyText(effectiveTitle(note));
        showToast('已复制标题');
      }
    });
    el('returnDismissBtn').addEventListener('click', () => {
      localStorage.removeItem(STORAGE_KEYS.PENDING_RETURN);
      renderReturnBanner();
    });

    // Detail view
    el('backBtn').addEventListener('click', () => {
      stopVoiceInput();
      persistCurrentEdits();
      pushStateSilently();
      el('detailView').classList.add('hidden');
      el('listView').classList.remove('hidden');
      renderReturnBanner();
      renderList();
    });

    el('voiceInputBtn').addEventListener('click', toggleVoiceInput);
    el('submitAiReqBtn').addEventListener('click', async () => {
      stopVoiceInput();
      const text = el('aiReqInput').value.trim();
      if (!text) {
        el('aiReqInput').focus();
        showToast('请先输入或语音说出修改意见');
        return;
      }
      const btn = el('submitAiReqBtn');
      btn.disabled = true;
      btn.textContent = '提交中…';
      try {
        await addAiRequest(currentNoteId, text);
        el('aiReqInput').value = '';
        renderAiRequestList();
        showToast('✅ 已同步给 AI 和电脑工作台！');
      } finally {
        btn.disabled = false;
        btn.textContent = '🚀 提交给 AI';
      }
    });

    el('detailPublishToggle').addEventListener('click', () => {
      if (!currentNoteId) return;
      const pub = !isPublished(currentNoteId);
      markPublished(currentNoteId, pub);
      updateDetailPublishToggle();
      showToast(pub ? '已标为「已发 ✅」' : '已移回「待发」');
      if (pub) {
        setTimeout(() => el('backBtn').click(), 500);
      }
    });

    el('promoteReadyBtn').addEventListener('click', () => {
      if (!currentNoteId) return;
      const note = (feed.notes || []).find((n) => n.id === currentNoteId);
      if (!note) return;
      const promotedOnMobile = !!(getNoteEntry(note.id)?.bucketOverride === 'ready' && note.bucket !== 'ready');
      if (promotedOnMobile) {
        promoteNoteToReady(note.id, false);
        updateDetailStageBar();
        showToast('↩ 已撤回原预审状态');
      } else {
        promoteNoteToReady(note.id, true);
        updateDetailStageBar();
        showToast('✅ 已转为「待发布」，电脑同步后自动移入待发布目录');
      }
    });

    el('deleteDraftBtn').addEventListener('click', () => {
      if (!currentNoteId) return;
      const note = (feed.notes || []).find((n) => n.id === currentNoteId);
      if (!note) return;
      if (isDeleted(note.id)) {
        markDeleted(note.id, false);
        updateDetailPublishToggle();
        showToast('↩ 已恢复到「待发」');
        return;
      }
      const title = effectiveTitle(note);
      if (!confirm(`确认删除待发《${title}》吗？\n同步到电脑后将安全移入废纸篓（同步前可在「已删」页签撤销）。`)) {
        return;
      }
      markDeleted(note.id, true);
      showToast('🗑 已删除待发（可在「已删」页签撤销）');
      setTimeout(() => el('backBtn').click(), 350);
    });

    el('slideCarousel').addEventListener('scroll', () => {
      const c = el('slideCarousel');
      const note = (feed.notes || []).find((n) => n.id === currentNoteId);
      if (!note || !c.clientWidth) return;
      const idx = Math.round(c.scrollLeft / c.clientWidth) + 1;
      el('slideCounter').textContent = `${Math.min(Math.max(idx, 1), note.images.length)} / ${note.images.length}`;
    });

    ['titleInput', 'bodyInput', 'tagsInput', 'pollInput', 'firstCommentInput'].forEach((id) => {
      el(id).addEventListener('input', persistCurrentEdits);
    });

    el('copyTitleInline').addEventListener('click', async () => {
      await copyText(el('titleInput').value.trim());
      showToast('已复制标题');
    });
    el('copyBodyInline').addEventListener('click', async () => {
      await copyText(el('bodyInput').value.trim());
      showToast('已复制正文');
    });
    el('copyPollInline').addEventListener('click', async () => {
      await copyText(el('pollInput').value.trim());
      showToast('已复制投票内容');
    });
    el('copyFirstCommentInline').addEventListener('click', async () => {
      await copyText(el('firstCommentInput').value.trim());
      showToast('已复制 5 分钟首评');
    });
    el('copyTitleQuick').addEventListener('click', async () => {
      await copyText(el('titleInput').value.trim());
      showToast('已复制标题');
    });
    el('copyBodyTagsQuick').addEventListener('click', async () => {
      const combined = [el('bodyInput').value.trim(), el('tagsInput').value.trim()].filter(Boolean).join('\n\n');
      await copyText(combined);
      showToast('已复制正文和话题');
    });

    el('saveImagesBtn').addEventListener('click', saveAllSlidesNativeShare);
    el('goXhsBtn').addEventListener('click', copyAndGoXiaohongshu);

    el('lightboxClose').addEventListener('click', () => el('lightbox').classList.add('hidden'));
    el('lightbox').addEventListener('click', (e) => {
      if (e.target === el('lightbox')) el('lightbox').classList.add('hidden');
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && !el('listView').classList.contains('hidden')) {
        renderReturnBanner();
      }
    });
  }

  // ---- Init ----
  applyQueryDefaults();
  wireEvents();

  if ('serviceWorker' in navigator) {
    const hadController = !!navigator.serviceWorker.controller;
    let swReloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || swReloaded) return;
      swReloaded = true;
      window.location.reload();
    });
    navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' })
      .then((reg) => { reg.update().catch(() => {}); })
      .catch(() => {});
  }

  const savedPinHash = localStorage.getItem(STORAGE_KEYS.PIN_HASH);
  if (!savedPinHash) {
    openLockScreen('set1');
  } else {
    openLockScreen('unlock');
  }
})();
