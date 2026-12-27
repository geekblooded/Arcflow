/**
 * Arcflow — Background Service Worker (Manifest V3)
 *
 * Powers:
 * 1. Default settings initialization & migration (`DiaPatches.dylib` parity)
 * 2. Dynamic injection into already-open HTTP(S) tabs on install/reload
 * 3. Keyboard command shortcuts (`Cmd+K`, `Cmd+Shift+L`, `Cmd+Shift+C`, `Cmd+Shift+D`)
 * 4. Open-tab querying, switching, closing (`_DPCloseFromTabSwitcherEntry`), pinning, & reopening
 * 5. Smart Tab Grouping: `Group Tabs by Domain` (`_DPGroupTabsEntry`) & `Tidy Tabs` (`_DPTidyTabsEntry`)
 * 6. Full-screen & Frameless browser window (`type: 'popup'`) management
 */

const DEFAULT_SETTINGS = {
  enabled: false,
  activationMode: 'fullscreen',
  edgeToEdge: false,        // _DPEdgeToEdgeEntry
  bezelSize: 10,
  cornerRadius: 12,
  squareSidebarCorners: false, // _DPSquareSidebarCornersEntry
  frameColor: '#ebecf7',
  framePreset: 'arc-lavender', // 'arc-lavender' | 'frost' | 'warm-sand' | 'mint-sage' | 'rose-quartz' | 'sky-breeze' | 'obsidian' | 'glass' | 'arc-navy' | 'warm-clay' | 'midnight-purple' | 'forest-night' | 'custom'
  insetContent: true,
  showInnerBorder: true,
  commandBarEnabled: true,
  openNewTabInCommandBar: true, // _DPOpenOverBlank
  commandBarPosition: 'spotlight', // 'spotlight' | 'center' (_DPCommandBarPositions)
  commandBarBlur: true,     // _DPCommandBarBlurEntry
  commandBarBlurRadius: 18,
  commandBarDarken: true,   // _DPCommandBarDarkenEntry
  commandBarDarkness: 48,
  commandBarKeepText: true, // _DPCommandBarKeepTextEntry
  compactCommandBar: false, // _DPCompactCommandBarEntry
  copyURLToast: true,       // _DPCopyToastEntry
  revealToolbarOnHover: true, // _DPRevealToolbarOnHoverEntry
  sidebarMode: 'always',    // 'auto' | 'always' | 'pinned' | 'off'
  hidePinnedTabBorder: false, // _DPHidePinnedTabBorderEntry
  diaShortcutsEnabled: true, // Use Arcflow keyboard shortcuts
  uiTheme: 'light',
  userChangedTheme: false,
  searchEngine: 'google',
  autoArchiveHours: 12,
  stripTrackingParams: true,
  pinnedSectionCollapsed: false
};

const TAB_GROUP_COLORS = ['blue', 'purple', 'cyan', 'green', 'yellow', 'orange', 'pink', 'red', 'grey'];
const FOLDER_PARENT_KEY = 'arcchromeFolderParents';
const RECENT_TABS_KEY = 'arcflowRecentTabsByWindow';
const SPACES_KEY = 'arcflowSpaces';
const ACTIVE_SPACE_KEY = 'arcflowActiveSpaceId';
const TAB_SPACES_KEY = 'arcflowTabSpaces';
const GROUP_SPACES_KEY = 'arcflowGroupSpaces';
const FAVORITES_KEY = 'arcflowFavorites';
const PINNED_ORIGINS_KEY = 'arcflowPinnedOrigins';
const CUSTOM_TITLES_KEY = 'arcflowCustomTabTitles';
const FOLDER_ICONS_KEY = 'arcflowFolderIcons';
const ARCHIVE_KEY = 'arcflowArchivedTabs';
const TAB_LAST_ACTIVE_KEY = 'arcflowTabLastActive';
const COLLAPSED_FOLDERS_KEY = 'arcflowCollapsedFolders';
const SIDEBAR_SCROLL_KEY = 'arcflowSidebarScrollByWindow';
const FOLDER_SNAPSHOT_KEY = 'arcflowFolderSnapshot';
const FOLDER_SYNC_BACKUP_KEY = 'arcflowFolderTreeBackup';
const GROUP_UID_MAP_KEY = 'arcflowGroupUidMap';
const TAB_META_SNAPSHOT_KEY = 'arcflowTabMetaByUrl';
const EXPLICIT_ACTIVE_KEY = 'arcflowExplicitlyActivated';
const AUTO_ARCHIVE_ALARM = 'arcflow-auto-archive';

const closingWindowIds = new Set();

function normalizeUrlForMatch(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return rawUrl;
    u.hash = '';
    let s = u.toString();
    if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
    return s;
  } catch {
    return rawUrl.trim();
  }
}

async function getCollapsedFoldersList() {
  try {
    const stored = await chrome.storage.local.get({ [COLLAPSED_FOLDERS_KEY]: [] });
    const raw = stored[COLLAPSED_FOLDERS_KEY];
    if (Array.isArray(raw)) {
      return [...new Set(raw.filter((k) => typeof k === 'string' && k.length > 0))];
    }
    if (raw && typeof raw === 'object') {
      return Object.keys(raw).filter((k) => Boolean(raw[k]));
    }
    return [];
  } catch {
    return [];
  }
}

async function setFolderCollapsedInStorage(folderKey, collapsed) {
  if (!folderKey || typeof folderKey !== 'string') return getCollapsedFoldersList();
  const list = await getCollapsedFoldersList();
  const set = new Set(list);
  if (collapsed) set.add(folderKey);
  else set.delete(folderKey);
  const next = Array.from(set);
  await chrome.storage.local.set({ [COLLAPSED_FOLDERS_KEY]: next });
  return next;
}

async function getSidebarScrollTop(windowId) {
  if (!Number.isInteger(windowId)) return null;
  try {
    const stored = await chrome.storage.session.get({ [SIDEBAR_SCROLL_KEY]: {} });
    const byWindow = stored[SIDEBAR_SCROLL_KEY] || {};
    if (!(String(windowId) in byWindow)) return null;
    const val = Number(byWindow[String(windowId)]);
    return Number.isFinite(val) && val >= 0 ? Math.round(val) : null;
  } catch {
    return null;
  }
}

async function setSidebarScrollTop(windowId, scrollTop) {
  if (!Number.isInteger(windowId)) return 0;
  const clamped = Math.max(0, Math.round(Number(scrollTop) || 0));
  try {
    const stored = await chrome.storage.session.get({ [SIDEBAR_SCROLL_KEY]: {} });
    const byWindow = stored[SIDEBAR_SCROLL_KEY] || {};
    byWindow[String(windowId)] = clamped;
    await chrome.storage.session.set({ [SIDEBAR_SCROLL_KEY]: byWindow });
  } catch {
    // Ignore transient session storage errors
  }
  return clamped;
}

let folderSyncQueue = Promise.resolve();
let syncBackupTimer = null;

function scheduleSyncFolderBackup(records) {
  clearTimeout(syncBackupTimer);
  syncBackupTimer = setTimeout(() => {
    try {
      const compact = (Array.isArray(records) ? records : []).slice(0, 32).map((r) => ({
        u: r.uid,
        t: String(r.title || 'Folder').slice(0, 50),
        c: r.color || 'grey',
        pu: r.parentUid || null,
        pt: r.parentTitle ? String(r.parentTitle).slice(0, 50) : null,
        pc: r.parentColor || null,
        i: r.icon || '',
        s: r.spaceId || 'default',
        k: r.collapsed ? 1 : 0,
        urls: (Array.isArray(r.tabUrls) ? r.tabUrls : []).slice(0, 5).map((u) => u.slice(0, 120))
      }));
      const json = JSON.stringify(compact);
      if (json.length <= 7000) {
        chrome.storage.sync.set({ [FOLDER_SYNC_BACKUP_KEY]: compact }).catch(() => {});
      }
    } catch {
      // Ignore sync quota errors
    }
  }, 400);
}

function reconcileFolderMetadata(options = {}) {
  const run = async () => {
    if (!chrome.tabGroups || typeof chrome.tabGroups.query !== 'function') return null;
    let allGroups = [];
    let allTabs = [];
    try {
      [allGroups, allTabs] = await Promise.all([
        chrome.tabGroups.query({}),
        chrome.tabs.query({})
      ]);
    } catch {
      return null;
    }

    const [localStored, sessionStored, spacesState] = await Promise.all([
      chrome.storage.local.get({
        [FOLDER_PARENT_KEY]: {},
        [GROUP_SPACES_KEY]: {},
        [FOLDER_ICONS_KEY]: {},
        [COLLAPSED_FOLDERS_KEY]: [],
        [FOLDER_SNAPSHOT_KEY]: []
      }),
      chrome.storage.session.get({ [GROUP_UID_MAP_KEY]: {} }),
      getSpacesState()
    ]);

    const folderParents = { ...(localStored[FOLDER_PARENT_KEY] || {}) };
    const groupSpaces = { ...(localStored[GROUP_SPACES_KEY] || {}) };
    const folderIcons = { ...(localStored[FOLDER_ICONS_KEY] || {}) };
    const collapsedSet = new Set(
      Array.isArray(localStored[COLLAPSED_FOLDERS_KEY]) ? localStored[COLLAPSED_FOLDERS_KEY] : []
    );
    let snapshot = Array.isArray(localStored[FOLDER_SNAPSHOT_KEY])
      ? localStored[FOLDER_SNAPSHOT_KEY].map((r) => ({ ...r }))
      : [];
    const groupUidMap = { ...(sessionStored[GROUP_UID_MAP_KEY] || {}) };
    const validSpaceIds = new Set(spacesState.spaces.map((s) => s.id));
    const defaultSpaceId = spacesState.spaces[0]?.id || 'default';

    // Seed from chrome.storage.sync backup if local snapshot was cleared (e.g. reinstall)
    if (snapshot.length === 0) {
      try {
        const syncData = await chrome.storage.sync.get({ [FOLDER_SYNC_BACKUP_KEY]: [] });
        const backup = syncData[FOLDER_SYNC_BACKUP_KEY];
        if (Array.isArray(backup) && backup.length > 0) {
          snapshot = backup.map((b) => ({
            uid: b.u || `fld-sync-${Math.random().toString(36).slice(2, 8)}`,
            lastGroupId: -1,
            title: b.t || 'Folder',
            color: b.c || 'grey',
            parentUid: b.pu || null,
            parentTitle: b.pt || null,
            parentColor: b.pc || null,
            icon: b.i || '',
            spaceId: b.s || defaultSpaceId,
            collapsed: Boolean(b.k),
            tabUrls: Array.isArray(b.urls) ? b.urls : [],
            updatedAt: Date.now()
          }));
        }
      } catch {
        // Ignore sync read errors
      }
    }

    // Handle explicit deletion of a folder (e.g., DIA_DELETE_FOLDER or manual ungroup in open window)
    if (Number.isInteger(options.removedGroupId) && options.removedGroupId >= 0) {
      const remKey = String(options.removedGroupId);
      const removedUid = groupUidMap[remKey] || snapshot.find((r) => r.lastGroupId === options.removedGroupId)?.uid || null;
      delete groupUidMap[remKey];
      delete folderParents[remKey];
      for (const [childKey, parentId] of Object.entries(folderParents)) {
        if (Number(parentId) === options.removedGroupId) delete folderParents[childKey];
      }
      delete groupSpaces[remKey];
      delete folderIcons[remKey];
      collapsedSet.delete(`group-${options.removedGroupId}`);
      if (removedUid) {
        snapshot = snapshot.filter((r) => r.uid !== removedUid);
        for (const r of snapshot) {
          if (r.parentUid === removedUid) {
            r.parentUid = null;
            r.parentTitle = null;
            r.parentColor = null;
          }
        }
      }
    }

    if (allGroups.length === 0) {
      if (options.removedGroupId !== undefined) {
        await Promise.all([
          chrome.storage.local.set({
            [FOLDER_PARENT_KEY]: folderParents,
            [GROUP_SPACES_KEY]: groupSpaces,
            [FOLDER_ICONS_KEY]: folderIcons,
            [COLLAPSED_FOLDERS_KEY]: Array.from(collapsedSet),
            [FOLDER_SNAPSHOT_KEY]: snapshot
          }),
          chrome.storage.session.set({ [GROUP_UID_MAP_KEY]: groupUidMap })
        ]);
        scheduleSyncFolderBackup(snapshot);
      }
      return { folderParents, groupSpaces, folderIcons, collapsedFolders: Array.from(collapsedSet) };
    }

    const tabsByGroup = new Map();
    for (const t of allTabs) {
      if (t.groupId !== undefined && t.groupId >= 0) {
        if (!tabsByGroup.has(t.groupId)) tabsByGroup.set(t.groupId, []);
        tabsByGroup.get(t.groupId).push(t);
      }
    }

    const liveGroups = allGroups.map((g) => {
      const gTabs = (tabsByGroup.get(g.id) || []).sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      const tabUrls = gTabs
        .map((t) => normalizeUrlForMatch(t.url))
        .filter(Boolean)
        .slice(0, 20);
      return {
        id: g.id,
        windowId: g.windowId,
        title: (g.title || 'Folder').trim() || 'Folder',
        color: g.color || 'grey',
        collapsed: Boolean(g.collapsed),
        tabUrls
      };
    });

    const liveGroupIds = new Set(liveGroups.map((g) => g.id));
    const snapshotByUid = new Map(snapshot.map((r) => [r.uid, r]));
    const claimedUids = new Set();
    const unmatchedGroups = [];
    let needsRemap = false;

    for (const lg of liveGroups) {
      const mappedUid = groupUidMap[String(lg.id)];
      if (mappedUid && snapshotByUid.has(mappedUid) && !claimedUids.has(mappedUid)) {
        claimedUids.add(mappedUid);
      } else {
        needsRemap = true;
        unmatchedGroups.push(lg);
      }
    }

    let groupsToSyncNativeCollapse = [];
    // Score and match any unmapped live groups against saved snapshot records
    const matchedFromSnapshotIds = new Set();
    if (unmatchedGroups.length > 0) {
      const candidatePairs = [];
      for (const lg of unmatchedGroups) {
        const lgTitleLower = lg.title.toLowerCase();
        const lgUrlSet = new Set(lg.tabUrls);
        for (const rec of snapshot) {
          if (claimedUids.has(rec.uid)) continue;
          let score = 0;
          const recTitleLower = String(rec.title || 'Folder').trim().toLowerCase();
          const recUrls = Array.isArray(rec.tabUrls) ? rec.tabUrls : [];
          let urlMatches = 0;
          for (const u of recUrls) {
            if (lgUrlSet.has(u)) urlMatches++;
          }
          if (lgTitleLower === recTitleLower) {
            score += lg.color === rec.color ? 120 : 85;
            if (rec.lastGroupId === lg.id) score += 200;
          }
          if (urlMatches > 0) {
            score += urlMatches * 30;
            if (recUrls.length > 0 && urlMatches / recUrls.length >= 0.5) {
              score += 45;
            }
          }
          if (score >= 60) {
            candidatePairs.push({ lg, rec, score });
          }
        }
      }

      const groupsToCollapseNatively = [];
      candidatePairs.sort((a, b) => b.score - a.score);
      for (const { lg, rec } of candidatePairs) {
        if (matchedFromSnapshotIds.has(lg.id) || claimedUids.has(rec.uid)) continue;
        matchedFromSnapshotIds.add(lg.id);
        claimedUids.add(rec.uid);
        groupUidMap[String(lg.id)] = rec.uid;

        // Restore custom icon, Space, and collapsed state from snapshot (authoritative on new groupIds)
        const gKey = String(lg.id);
        if (rec.icon) folderIcons[gKey] = rec.icon;
        else if (rec.lastGroupId !== lg.id) delete folderIcons[gKey];

        if (rec.spaceId && validSpaceIds.has(rec.spaceId)) {
          groupSpaces[gKey] = rec.spaceId;
        }
        const groupHasActiveTab = (tabsByGroup.get(lg.id) || []).some((t) => t.active);
        if (rec.collapsed || lg.collapsed) {
          collapsedSet.add(`group-${lg.id}`);
          if (rec.collapsed && !lg.collapsed && !groupHasActiveTab) {
            groupsToCollapseNatively.push(lg.id);
          }
        } else {
          collapsedSet.delete(`group-${lg.id}`);
        }
      }

      groupsToSyncNativeCollapse = groupsToCollapseNatively;
      // Assign fresh UIDs to genuinely new or pre-existing groups not in snapshot
      for (const lg of unmatchedGroups) {
        if (matchedFromSnapshotIds.has(lg.id)) continue;
        const newUid = `fld-${Date.now()}-${lg.id}-${Math.random().toString(36).slice(2, 7)}`;
        groupUidMap[String(lg.id)] = newUid;
        claimedUids.add(newUid);
        if (lg.collapsed) {
          collapsedSet.add(`group-${lg.id}`);
        }
        const rec = {
          uid: newUid,
          lastGroupId: lg.id,
          title: lg.title,
          color: lg.color,
          tabUrls: lg.tabUrls,
          parentUid: null,
          parentTitle: null,
          parentColor: null,
          icon: folderIcons[String(lg.id)] || '',
          spaceId: groupSpaces[String(lg.id)] || defaultSpaceId,
          collapsed: collapsedSet.has(`group-${lg.id}`) || lg.collapsed,
          updatedAt: Date.now()
        };
        snapshot.push(rec);
        snapshotByUid.set(newUid, rec);
      }
    }

    // Build reverse lookup: uid -> live group
    const liveGroupByUid = new Map();
    const liveGroupById = new Map();
    for (const lg of liveGroups) {
      liveGroupById.set(lg.id, lg);
      const uid = groupUidMap[String(lg.id)];
      if (uid) liveGroupByUid.set(uid, lg);
    }

    // Restore parentGroupId relationships when groupIds changed or when remapping
    if (needsRemap) {
      // Clear stale numeric parent links on newly remapped groups first so reused groupIds never collide
      for (const lg of unmatchedGroups) {
        if (matchedFromSnapshotIds.has(lg.id)) {
          const rec = snapshotByUid.get(groupUidMap[String(lg.id)]);
          if (!rec || rec.lastGroupId !== lg.id) {
            delete folderParents[String(lg.id)];
          }
        }
      }

      for (const lg of liveGroups) {
        const gKey = String(lg.id);
        const isRemapped = matchedFromSnapshotIds.has(lg.id);
        const existingParentId = Number(folderParents[gKey] ?? -1);
        if (!isRemapped && existingParentId >= 0 && liveGroupIds.has(existingParentId) && existingParentId !== lg.id) {
          continue;
        }
        const uid = groupUidMap[gKey];
        const rec = uid ? snapshotByUid.get(uid) : null;
        if (!rec) continue;

        let targetParentGroup = null;
        if (rec.parentUid && liveGroupByUid.has(rec.parentUid)) {
          const candidate = liveGroupByUid.get(rec.parentUid);
          if (candidate.windowId === lg.windowId && candidate.id !== lg.id) {
            targetParentGroup = candidate;
          }
        }
        if (!targetParentGroup && rec.parentTitle) {
          const pTitleLower = String(rec.parentTitle).trim().toLowerCase();
          targetParentGroup =
            liveGroups.find(
              (cand) =>
                cand.windowId === lg.windowId &&
                cand.id !== lg.id &&
                cand.title.toLowerCase() === pTitleLower &&
                (!rec.parentColor || cand.color === rec.parentColor)
            ) ||
            liveGroups.find(
              (cand) =>
                cand.windowId === lg.windowId &&
                cand.id !== lg.id &&
                cand.title.toLowerCase() === pTitleLower
            ) ||
            null;
        }

        if (targetParentGroup) {
          // Guard against cycles
          let ancestor = targetParentGroup.id;
          const seen = new Set([lg.id]);
          let cyclic = false;
          while (ancestor >= 0) {
            if (seen.has(ancestor)) { cyclic = true; break; }
            seen.add(ancestor);
            ancestor = Number(folderParents[String(ancestor)] ?? -1);
          }
          if (!cyclic) {
            folderParents[gKey] = targetParentGroup.id;
          }
        } else if (isRemapped || (existingParentId >= 0 && !liveGroupIds.has(existingParentId))) {
          delete folderParents[gKey];
        }
      }
    }

    // Clean up stale numeric keys that are no longer live (snapshot preserves their history)
    for (const k of Object.keys(folderParents)) {
      const childId = Number(k);
      const parentId = Number(folderParents[k]);
      if (!liveGroupIds.has(childId) || !liveGroupIds.has(parentId) || childId === parentId) {
        delete folderParents[k];
      }
    }
    for (const k of Object.keys(groupSpaces)) {
      if (!liveGroupIds.has(Number(k))) delete groupSpaces[k];
    }
    for (const k of Object.keys(folderIcons)) {
      if (!liveGroupIds.has(Number(k))) delete folderIcons[k];
    }
    for (const k of Array.from(collapsedSet)) {
      const m = /^group-(\d+)$/.exec(k);
      if (m && !liveGroupIds.has(Number(m[1]))) collapsedSet.delete(k);
    }
    for (const k of Object.keys(groupUidMap)) {
      if (!liveGroupIds.has(Number(k))) delete groupUidMap[k];
    }

    // Refresh snapshot records from authoritative live state
    const now = Date.now();
    for (const lg of liveGroups) {
      const gKey = String(lg.id);
      const uid = groupUidMap[gKey];
      let rec = snapshotByUid.get(uid);
      if (!rec) {
        rec = { uid };
        snapshot.push(rec);
        snapshotByUid.set(uid, rec);
      }
      const parentGroupId = Number(folderParents[gKey] ?? -1);
      const parentLg = parentGroupId >= 0 ? liveGroupById.get(parentGroupId) : null;
      const parentUid = parentGroupId >= 0 ? (groupUidMap[String(parentGroupId)] || null) : null;

      rec.lastGroupId = lg.id;
      rec.title = lg.title;
      rec.color = lg.color;
      if (lg.tabUrls.length > 0) rec.tabUrls = lg.tabUrls;
      rec.parentUid = parentUid;
      rec.parentTitle = parentLg ? parentLg.title : null;
      rec.parentColor = parentLg ? parentLg.color : null;
      rec.icon = folderIcons[gKey] || '';
      rec.spaceId = groupSpaces[gKey] || defaultSpaceId;
      rec.collapsed = collapsedSet.has(`group-${lg.id}`);
      rec.updatedAt = now;
    }

    // Keep live folders + up to 40 most recent historical folders (for closed-window restore)
    snapshot.sort((a, b) => {
      const aLive = claimedUids.has(a.uid) ? 1 : 0;
      const bLive = claimedUids.has(b.uid) ? 1 : 0;
      if (aLive !== bLive) return bLive - aLive;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });
    snapshot = snapshot.slice(0, Math.max(liveGroups.length + 30, 60));

    await Promise.all([
      chrome.storage.local.set({
        [FOLDER_PARENT_KEY]: folderParents,
        [GROUP_SPACES_KEY]: groupSpaces,
        [FOLDER_ICONS_KEY]: folderIcons,
        [COLLAPSED_FOLDERS_KEY]: Array.from(collapsedSet),
        [FOLDER_SNAPSHOT_KEY]: snapshot
      }),
      chrome.storage.session.set({ [GROUP_UID_MAP_KEY]: groupUidMap })
    ]);
    if (groupsToSyncNativeCollapse.length > 0 && chrome.tabGroups?.update) {
      for (const gid of groupsToSyncNativeCollapse) {
        suppressedNativeGroupUpdates.set(gid, Date.now());
        await chrome.tabGroups.update(gid, { collapsed: true }).catch(() => {});
      }
    }
    scheduleSyncFolderBackup(snapshot);

    return { folderParents, groupSpaces, folderIcons, collapsedFolders: Array.from(collapsedSet) };
  };

  folderSyncQueue = folderSyncQueue.then(run, run);
  return folderSyncQueue;
}

const SPACE_SHAPES = ['circle', 'square', 'triangle', 'diamond', 'hexagon', 'star'];
const DEFAULT_SPACE = {
  id: 'default',
  name: 'Workspace',
  icon: 'circle',
  themePreset: 'arc-lavender',
  frameColor: '#ebecf7',
  uiTheme: 'light',
  lastActiveTabId: null
};

async function getSpacesState() {
  const stored = await chrome.storage.local.get({
    [SPACES_KEY]: [DEFAULT_SPACE],
    [ACTIVE_SPACE_KEY]: 'default'
  });
  let spaces = Array.isArray(stored[SPACES_KEY]) && stored[SPACES_KEY].length
    ? stored[SPACES_KEY]
    : [{ ...DEFAULT_SPACE }];
  let activeSpaceId = stored[ACTIVE_SPACE_KEY] || spaces[0].id;
  if (!spaces.some((s) => s.id === activeSpaceId)) activeSpaceId = spaces[0].id;
  return { spaces, activeSpaceId };
}

async function getFavoritesList() {
  const stored = await chrome.storage.local.get({ [FAVORITES_KEY]: [] });
  return Array.isArray(stored[FAVORITES_KEY]) ? stored[FAVORITES_KEY].slice(0, 12) : [];
}

async function getArchiveList() {
  const stored = await chrome.storage.local.get({ [ARCHIVE_KEY]: [] });
  return Array.isArray(stored[ARCHIVE_KEY]) ? stored[ARCHIVE_KEY] : [];
}

async function appendArchivedTabs(entries) {
  if (!entries.length) return [];
  const current = await getArchiveList();
  const next = [...entries, ...current].slice(0, 300);
  await chrome.storage.local.set({ [ARCHIVE_KEY]: next });
  return next;
}

async function touchTabLastActive(tabId) {
  if (!Number.isInteger(tabId)) return;
  try {
    const stored = await chrome.storage.local.get({ [TAB_LAST_ACTIVE_KEY]: {} });
    const map = stored[TAB_LAST_ACTIVE_KEY] || {};
    map[String(tabId)] = Date.now();
    await chrome.storage.local.set({ [TAB_LAST_ACTIVE_KEY]: map });
  } catch {
    // Ignore transient storage errors
  }
}

async function runAutoArchiveSweep() {
  try {
    const { enabled = false, autoArchiveHours = 12 } = await chrome.storage.sync.get({
      enabled: false,
      autoArchiveHours: 12
    });
    if (!enabled || !Number(autoArchiveHours) || Number(autoArchiveHours) <= 0) return;
    const cutoff = Date.now() - Number(autoArchiveHours) * 3600 * 1000;
    const [tabs, stored] = await Promise.all([
      chrome.tabs.query({}),
      chrome.storage.local.get({
        [TAB_LAST_ACTIVE_KEY]: {},
        [TAB_SPACES_KEY]: {}
      })
    ]);
    const lastActive = stored[TAB_LAST_ACTIVE_KEY] || {};
    const tabSpaces = stored[TAB_SPACES_KEY] || {};
    const byWindow = new Map();
    for (const t of tabs) {
      if (!byWindow.has(t.windowId)) byWindow.set(t.windowId, []);
      byWindow.get(t.windowId).push(t);
    }
    const toArchive = [];
    for (const [, winTabs] of byWindow.entries()) {
      if (winTabs.length <= 1) continue;
      let remaining = winTabs.length;
      for (const t of winTabs) {
        if (remaining <= 1) break;
        if (t.active || t.pinned || t.audible || (t.groupId && t.groupId > -1)) continue;
        if (!isInjectableUrl(t.url)) continue;
        const ts = lastActive[String(t.id)] || t.lastAccessed || Date.now();
        if (ts < cutoff) {
          toArchive.push(t);
          remaining--;
        }
      }
    }
    if (!toArchive.length) return;
    const archivedEntries = toArchive.map((t) => ({
      id: `arch-${Date.now()}-${t.id}-${Math.random().toString(36).slice(2, 6)}`,
      title: t.title || t.url || 'Untitled',
      url: t.url,
      favIconUrl: t.favIconUrl || '',
      spaceId: tabSpaces[String(t.id)] || 'default',
      archivedAt: Date.now(),
      reason: 'auto'
    }));
    await appendArchivedTabs(archivedEntries);
    await chrome.tabs.remove(toArchive.map((t) => t.id));
    await broadcastTabsUpdated();
  } catch {
    // Ignore sweep errors
  }
}

function ensureAutoArchiveAlarm() {
  try {
    chrome.alarms?.create?.(AUTO_ARCHIVE_ALARM, { periodInMinutes: 30 });
  } catch {
    // Alarms unavailable
  }
}
chrome.alarms?.onAlarm?.addListener((alarm) => {
  if (alarm?.name === AUTO_ARCHIVE_ALARM) void runAutoArchiveSweep();
});
ensureAutoArchiveAlarm();
let recentTabsWriteQueue = Promise.resolve();

function recordRecentTab({ tabId, windowId }) {
  if (!Number.isInteger(tabId) || !Number.isInteger(windowId)) return recentTabsWriteQueue;
  recentTabsWriteQueue = recentTabsWriteQueue.then(async () => {
    const stored = await chrome.storage.session.get(RECENT_TABS_KEY);
    const byWindow = stored[RECENT_TABS_KEY] || {};
    const previous = Array.isArray(byWindow[String(windowId)]) ? byWindow[String(windowId)] : [];
    byWindow[String(windowId)] = [tabId, ...previous.filter((id) => id !== tabId)].slice(0, 100);
    await chrome.storage.session.set({ [RECENT_TABS_KEY]: byWindow });
  }).catch(() => {});
  return recentTabsWriteQueue;
}

function isInjectableUrl(url) {
  if (!url) return false;
  return url.startsWith('http://') || url.startsWith('https://');
}

function isRestrictedWebUrl(url) {
  if (!url) return false;
  return /^https?:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)(\/|$)/i.test(url);
}

function isMessageableExtensionPage(url) {
  if (!url || !chrome.runtime?.getURL) return false;
  return url.startsWith(chrome.runtime.getURL('newtab/'));
}

const inFlightInjections = new Map();
const lastAutoReloadByTab = new Map();
const suppressedNativeGroupUpdates = new Map();

async function ensureTabInjectedWithDetail(tabId, url) {
  if (!tabId || !isInjectableUrl(url)) return { ok: false, restricted: true };
  if (isRestrictedWebUrl(url)) return { ok: false, restricted: true };

  if (inFlightInjections.has(tabId)) {
    return inFlightInjections.get(tabId);
  }

  const job = (async () => {
    try {
      await chrome.scripting.insertCSS({
        target: { tabId },
        files: ['styles/dia-frame.css']
      });
    } catch {
      // CSS already injected or restricted page
    }

    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ['content/fullscreen-frame.js', 'content/command-palette.js']
      });
      return { ok: true, restricted: false };
    } catch (err) {
      const msg = String(err || '');
      const restricted = /cannot access|extensions gallery|extensionssettings policy/i.test(msg);
      return { ok: false, restricted, error: msg };
    }
  })().finally(() => {
    inFlightInjections.delete(tabId);
  });

  inFlightInjections.set(tabId, job);
  return job;
}

async function ensureTabInjected(tabId, url) {
  const res = await ensureTabInjectedWithDetail(tabId, url);
  return res.ok;
}

async function ensureTabGroupExpandedForActiveTab(tab) {
  if (!tab || !(tab.groupId >= 0) || !chrome.tabGroups?.get || !chrome.tabGroups?.update) return;
  try {
    const grp = await chrome.tabGroups.get(tab.groupId);
    if (grp && grp.collapsed) {
      suppressedNativeGroupUpdates.set(tab.groupId, Date.now());
      await chrome.tabGroups.update(tab.groupId, { collapsed: false });
    }
  } catch {
    // Ignore unsupported group lookup
  }
}

async function reloadUnresponsiveTab(tabId, targetUrl) {
  if (!Number.isInteger(tabId)) return false;
  const now = Date.now();
  const lastAt = lastAutoReloadByTab.get(tabId) || 0;
  if (now - lastAt < 15000) return false;
  lastAutoReloadByTab.set(tabId, now);

  try {
    if (typeof chrome.tabs.reload === 'function') {
      await chrome.tabs.reload(tabId);
      return true;
    }
  } catch {
    // Fall through to URL update if reload fails on uncommitted session entry
  }

  if (targetUrl && isInjectableUrl(targetUrl)) {
    try {
      await chrome.tabs.update(tabId, { url: targetUrl });
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

async function injectIntoAllOpenTabs(targetWindowId = null) {
  try {
    const { enabled = false } = await chrome.storage.sync.get({ enabled: false });
    if (!enabled || !await isArcflowActive()) return;
    // Only inject into currently active tabs upfront so dozens of sleeping/unopened
    // folder tabs are never woken simultaneously (avoiding renderer OOM/eviction).
    // Background tabs are injected on-demand in <15ms when activated.
    const query = Number.isInteger(targetWindowId)
      ? { windowId: targetWindowId, active: true }
      : { active: true };
    const activeTabs = await chrome.tabs.query(query);
    for (const tab of activeTabs) {
      const url = tab.url || tab.pendingUrl || '';
      if (tab.id && !tab.discarded && tab.status !== 'unloaded' && isInjectableUrl(url)) {
        await ensureTabInjected(tab.id, url);
        if (Number.isInteger(tab.windowId)) {
          await notifyWindowMode(tab.id, tab.windowId).catch(() => {});
        }
      }
    }
  } catch {
    // Ignore errors during startup enumeration
  }
}

async function initializeOrRestoreSession() {
  try {
    await reconcileFolderMetadata().catch(() => null);
    const active = await isArcflowActive();
    if (active) {
      await injectIntoAllOpenTabs();
      await broadcastTabsUpdated(null, { immediate: true });
    } else {
      // If browser restarted into non-fullscreen windows, keep popup state clean
      const { enabled = false } = await chrome.storage.sync.get({ enabled: false });
      if (enabled) {
        let anyFullscreen = false;
        try {
          const wins = await chrome.windows.getAll({ populate: false });
          anyFullscreen = wins.some((w) => w.type === 'normal' && w.state === 'fullscreen');
        } catch {
          // Ignore
        }
        if (!anyFullscreen) {
          await chrome.storage.sync.set({ enabled: false }).catch(() => {});
          await chrome.storage.local.set({ enabled: false, [EXPLICIT_ACTIVE_KEY]: false }).catch(() => {});
        }
      }
    }
  } catch {
    // Ignore startup errors
  }
}

chrome.runtime.onInstalled.addListener(async () => {
  try {
    const existing = await chrome.storage.sync.get(null);
    const { arcInsetDefaultMigrated } = await chrome.storage.local.get('arcInsetDefaultMigrated');
    const nextSettings = { ...DEFAULT_SETTINGS, ...existing, activationMode: 'fullscreen' };
    if (!arcInsetDefaultMigrated) nextSettings.insetContent = true;
    if (existing && existing.userChangedTheme && existing.uiTheme) {
      nextSettings.uiTheme = existing.uiTheme;
      nextSettings.userChangedTheme = true;
      if (existing.framePreset) nextSettings.framePreset = existing.framePreset;
      if (existing.frameColor) nextSettings.frameColor = existing.frameColor;
    }
    await chrome.storage.sync.set(nextSettings);
    await chrome.storage.local.set(nextSettings);
    await chrome.storage.local.set({ arcInsetDefaultMigrated: true });
  } catch (err) {
    console.error('[Arcflow] Failed to initialize settings:', err);
  }

  await initializeOrRestoreSession();
});

chrome.runtime.onStartup?.addListener(() => {
  void initializeOrRestoreSession();
});

// Also reconcile folders whenever the MV3 service worker wakes up
void reconcileFolderMetadata().catch(() => null);

async function sendToTabWithInjectionFallback(tab, payload) {
  if (!tab || !tab.id) return false;
  try {
    await chrome.tabs.sendMessage(tab.id, payload);
    return true;
  } catch {
    if (isInjectableUrl(tab.url)) {
      const injected = await ensureTabInjected(tab.id, tab.url);
      if (injected) {
        try {
          await chrome.tabs.sendMessage(tab.id, payload);
          return true;
        } catch {
          return false;
        }
      }
    }
    return false;
  }
}

async function toggleFramelessWindow(sourceTab) {
  try {
    const win = sourceTab?.windowId
      ? await chrome.windows.get(sourceTab.windowId)
      : await chrome.windows.getLastFocused();
    if (win.type !== 'normal') {
      return { ok: false, error: 'Full screen is available in a normal Chrome window.' };
    }
    const state = win.state === 'fullscreen' ? 'normal' : 'fullscreen';
    await chrome.windows.update(win.id, { state });
    return { ok: true, state };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

async function isArcflowActive() {
  const { arcflowActivated } = await chrome.storage.session.get('arcflowActivated');
  if (arcflowActivated === true) return true;

  // Recover seamlessly after extension reload/re-enable or MV3 wake-up ONLY when
  // the user had explicitly activated Arcflow and a normal window is still in fullscreen.
  try {
    const [{ enabled = false }, localState] = await Promise.all([
      chrome.storage.sync.get({ enabled: false }),
      chrome.storage.local.get({ [EXPLICIT_ACTIVE_KEY]: false })
    ]);
    if (!enabled || !localState[EXPLICIT_ACTIVE_KEY]) return false;
    if (chrome.windows && typeof chrome.windows.getAll === 'function') {
      const wins = await chrome.windows.getAll({ populate: false });
      const fsWin = wins.find((w) => w.type === 'normal' && w.state === 'fullscreen');
      if (fsWin) {
        await chrome.storage.session.set({
          arcflowActivated: true,
          arcFullscreenWindowId: fsWin.id
        });
        return true;
      }
    }
  } catch {
    // Ignore window lookup errors
  }
  return false;
}

async function notifyWindowMode(tabId, windowId, extra = {}) {
  if (!tabId || !windowId) return;
  try {
    const win = await chrome.windows.get(windowId);
    const activeFs = win.state === 'fullscreen' && await isArcflowActive();
    const payload = {
      type: 'DIA_WINDOW_STATE_CHANGED',
      isFullscreen: activeFs,
      isFrameless: win.type === 'popup',
      windowState: win.state,
      windowType: win.type,
      ...extra
    };
    try {
      const ack = await chrome.tabs.sendMessage(tabId, payload);
      if (ack && ack.ok) return;
    } catch {
      // Content script not running or renderer dead/unloaded — handle below
    }

    if (!activeFs && win.type !== 'popup') return;

    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) return;
    if (tab.active) {
      await ensureTabGroupExpandedForActiveTab(tab);
    }

    const tabUrl = tab.url || tab.pendingUrl || '';
    if (isMessageableExtensionPage(tabUrl)) {
      await chrome.tabs.sendMessage(tabId, payload).catch(() => {});
      return;
    }
    if (!isInjectableUrl(tabUrl) || isRestrictedWebUrl(tabUrl)) return;

    // If an active old/hibernated tab is discarded or unloaded, give Chrome 180ms to start its
    // native restore load; if it remains stuck unloaded/discarded, force a clean reload.
    if (tab.active) {
      if (tab.discarded || tab.status === 'unloaded') {
        setTimeout(async () => {
          const recheck = await chrome.tabs.get(tabId).catch(() => null);
          if (!recheck || !recheck.active) return;
          if (recheck.discarded || recheck.status === 'unloaded') {
            await reloadUnresponsiveTab(tabId, recheck.url || recheck.pendingUrl || tabUrl);
          } else if (recheck.status === 'complete') {
            void notifyWindowMode(tabId, windowId);
          }
        }, 180);
        return;
      }
      const frame = await chrome.webNavigation?.getFrame?.({ tabId, frameId: 0 }).catch(() => null);
      if (frame?.errorOccurred) {
        await reloadUnresponsiveTab(tabId, tabUrl);
        return;
      }
    } else if (tab.discarded || tab.status === 'unloaded') {
      return;
    }

    const inj = await ensureTabInjectedWithDetail(tabId, tabUrl);
    if (inj.ok) {
      await chrome.tabs.sendMessage(tabId, payload).catch(() => {});
      const sbPayload = await buildSidebarPayload(tabId, windowId);
      await chrome.tabs.sendMessage(tabId, {
        type: 'DIA_TABS_UPDATED',
        ...sbPayload
      }).catch(() => {});
      return;
    }

    // If injection failed on a non-restricted active tab (e.g. macOS killed/evicted renderer after days
    // of inactivity, causing the blank dark-slate screen), force a clean reload so Chrome spawns a live renderer.
    if (tab.active && !inj.restricted) {
      const latest = await chrome.tabs.get(tabId).catch(() => null);
      if (latest && latest.active) {
        if (latest.status !== 'loading') {
          await reloadUnresponsiveTab(tabId, latest.url || latest.pendingUrl || tabUrl);
        } else {
          // Tab is mid-wake loading; verify again once headers have had a moment to commit
          setTimeout(async () => {
            const checkTab = await chrome.tabs.get(tabId).catch(() => null);
            if (!checkTab || !checkTab.active) return;
            try {
              const ping = await chrome.tabs.sendMessage(tabId, { type: 'DIA_PING' });
              if (ping?.ok) return;
            } catch {
              // Still not reachable
            }
            const retryUrl = checkTab.url || checkTab.pendingUrl || tabUrl;
            const retryInj = await ensureTabInjectedWithDetail(tabId, retryUrl);
            if (retryInj.ok) {
              await chrome.tabs.sendMessage(tabId, payload).catch(() => {});
              const sbPayload = await buildSidebarPayload(tabId, windowId);
              await chrome.tabs.sendMessage(tabId, { type: 'DIA_TABS_UPDATED', ...sbPayload }).catch(() => {});
            } else if (!retryInj.restricted && checkTab.status !== 'loading') {
              await reloadUnresponsiveTab(tabId, retryUrl);
            }
          }, 900);
        }
      }
    }
  } catch {
    // Window or tab may have closed
  }
}

// Extract clean domain label for _DPGroupTabsEntry
function extractDomainLabel(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    let host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    const parts = host.split('.');
    if (parts.length >= 2) {
      const sld = parts[parts.length - 2];
      if (sld.length > 2 || parts.length === 2) {
        return sld.charAt(0).toUpperCase() + sld.slice(1);
      }
    }
    return host;
  } catch {
    return 'Other';
  }
}

// Smart intent & project folder classifier for "Tidy up"
const INTENT_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'your', 'you', 'are', 'was',
  'new', 'tab', 'page', 'home', 'google', 'search', 'web', 'app', 'com', 'org', 'net',
  'how', 'what', 'why', 'when', 'where', 'best', 'free', 'online', 'official', 'site',
  'login', 'sign', 'dashboard', 'welcome', 'untitled', 'index', 'http', 'https', 'www'
]);

function extractSignificantKeywords(tab) {
  const raw = `${tab.title || ''} ${ extractDomainLabel(tab.url || '') }`
    .replace(/[^a-zA-Z0-9\s]/g, ' ')
    .toLowerCase();
  const words = raw.split(/\s+/).filter((w) => w.length >= 3 && !INTENT_STOPWORDS.has(w) && !/^\d+$/.test(w));
  return [...new Set(words)];
}

function classifyTabIntentProject(tab, sharedProjectKeywordMap) {
  // 1. Check if tab belongs to a multi-tab shared project/topic cluster inferred from open tab titles
  if (sharedProjectKeywordMap) {
    const words = extractSignificantKeywords(tab);
    for (const [kw, projectTitle] of sharedProjectKeywordMap.entries()) {
      if (words.includes(kw)) {
        return projectTitle;
      }
    }
  }

  const title = (tab.title || '').toLowerCase();
  const url = (tab.url || '').toLowerCase();
  const combined = `${title} ${url}`;

  if (/figma\.com|dribbble\.com|behance\.net|iconly|hugeicons|mobbin|framer\.com|canva\.com|font|typography|design|ui|ux|prototype|color/.test(combined)) {
    return 'Design & UI';
  }
  if (/github\.com|gitlab\.com|stackoverflow\.com|localhost|127\.0\.0\.1|vercel\.com|netlify\.com|npmjs\.com|developer\.chrome\.com|mdn|docs\.|api|code|pull request|issue|repo|terminal/.test(combined)) {
    return 'Engineering & Dev';
  }
  if (/chatgpt\.com|claude\.ai|gemini\.google|perplexity\.ai|huggingface\.co|openai\.com|anthropic|arxiv\.org|scholar\.google|research|llm|model/.test(combined)) {
    return 'AI & Research';
  }
  if (/docs\.google\.com|sheets\.google|slides\.google|notion\.so|linear\.app|jira|atlassian|confluence|slack\.com|miro\.com|calendar\.google|trello|asana|roadmap|sprint/.test(combined)) {
    return 'Workspace & Docs';
  }
  if (/youtube\.com|netflix\.com|spotify\.com|twitch\.tv|vimeo\.com|soundcloud\.com|music|video|podcast/.test(combined)) {
    return 'Media & Watch';
  }
  if (/amazon\.|flipkart\.|ebay\.|nike\.|adidas\.|shop|cart|checkout|price|buy|store|product/.test(combined)) {
    return 'Shopping';
  }
  if (/mail\.google\.com|outlook\.|proton\.me|inbox|message/.test(combined)) {
    return 'Communications';
  }
  if (/twitter\.com|x\.com|reddit\.com|linkedin\.com|news\.ycombinator\.com|threads\.net|instagram\.com|medium\.com|substack\.com/.test(combined)) {
    return 'Social & Reading';
  }
  const domain = extractDomainLabel(tab.url);
  return domain && domain !== 'Other' ? `${domain} Space` : 'General Explore';
}

function buildSharedProjectMap(tabs) {
  const freq = new Map();
  for (const tab of tabs) {
    const words = extractSignificantKeywords(tab);
    for (const w of words) {
      freq.set(w, (freq.get(w) || 0) + 1);
    }
  }
  // Pick top specific keywords shared by at least 2 tabs (up to 3 dynamic project clusters)
  const candidates = [...freq.entries()]
    .filter(([w, count]) => count >= 2 && w.length >= 4)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3);

  const projectMap = new Map();
  for (const [kw] of candidates) {
    const formatted = kw.charAt(0).toUpperCase() + kw.slice(1);
    projectMap.set(kw, `${formatted} Project`);
  }
  return projectMap;
}

async function groupTabsByDomain(windowId) {
  try {
    const targetQuery = windowId ? { windowId } : { currentWindow: true };
    const tabs = await chrome.tabs.query(targetQuery);
    const loose = tabs.filter((t) => !t.pinned && (t.groupId == null || t.groupId < 0) && t.id && isInjectableUrl(t.url));
    if (loose.length === 0) {
      return { ok: true, groupsCreated: 0, tabsGrouped: 0, message: 'No loose ungrouped tabs to group.' };
    }

    const existingGroupsByTitle = new Map();
    if (chrome.tabGroups && typeof chrome.tabGroups.query === 'function') {
      try {
        const existingGroups = await chrome.tabGroups.query(windowId ? { windowId } : {});
        for (const g of existingGroups) {
          if (g.title) existingGroupsByTitle.set(g.title.trim().toLowerCase(), g.id);
        }
      } catch {
        // Ignore
      }
    }

    const byDomain = new Map();
    for (const tab of loose) {
      const label = extractDomainLabel(tab.url);
      if (!byDomain.has(label)) byDomain.set(label, []);
      byDomain.get(label).push(tab.id);
    }

    let groupsCreated = 0;
    let tabsGrouped = 0;
    let colorIdx = 0;

    for (const [domainLabel, tabIds] of byDomain.entries()) {
      if (tabIds.length < 1) continue;
      const existingGroupId = existingGroupsByTitle.get(domainLabel.toLowerCase());
      if (existingGroupId !== undefined) {
        await chrome.tabs.group({ groupId: existingGroupId, tabIds });
        tabsGrouped += tabIds.length;
        groupsCreated++;
      } else if (tabIds.length >= 2 || byDomain.size <= 4) {
        const groupId = await chrome.tabs.group({ tabIds });
        if (chrome.tabGroups && typeof chrome.tabGroups.update === 'function') {
          await chrome.tabGroups.update(groupId, {
            title: domainLabel,
            color: TAB_GROUP_COLORS[colorIdx % TAB_GROUP_COLORS.length]
          });
        }
        colorIdx++;
        groupsCreated++;
        tabsGrouped += tabIds.length;
      }
    }

    await reconcileFolderMetadata().catch(() => null);
    const message =
      groupsCreated > 0
        ? `Grouped ${tabsGrouped} tab${tabsGrouped === 1 ? '' : 's'} into ${groupsCreated} domain group${groupsCreated === 1 ? '' : 's'}`
        : 'No multi-tab domains found to group.';
    return { ok: true, groupsCreated, tabsGrouped, message };
  } catch (err) {
    return { ok: false, error: String(err), message: 'Could not group tabs in this window.' };
  }
}

async function tidyTabsBySubject(windowId) {
  try {
    const scopedWinId = Number.isInteger(windowId) ? windowId : null;
    const allTabs = await getEnrichedOpenTabs(scopedWinId);
    // Only organize loose ungrouped tabs so existing folders & nested structures are never overwritten
    const unpinned = allTabs.filter((t) => !t.pinned && (t.groupId == null || t.groupId < 0) && t.id);
    if (unpinned.length === 0) {
      return { ok: true, groupsCreated: 0, tabsGrouped: 0, message: 'All tabs are already organized into folders.' };
    }

    const existingGroupsByKey = new Map();
    for (const t of allTabs) {
      if (t.groupId >= 0 && t.groupTitle) {
        existingGroupsByKey.set(`${t.windowId}:${t.groupTitle.trim().toLowerCase()}`, t.groupId);
      }
    }

    const sharedProjectMap = buildSharedProjectMap(unpinned);
    const bySubject = new Map();
    for (const tab of unpinned) {
      const subject = classifyTabIntentProject(tab, sharedProjectMap);
      const key = `${tab.windowId}:${subject}`;
      if (!bySubject.has(key)) bySubject.set(key, { windowId: tab.windowId, subject, tabIds: [] });
      bySubject.get(key).tabIds.push(tab.id);
    }

    let groupsCreated = 0;
    let tabsGrouped = 0;
    let colorIdx = 0;

    for (const { windowId: tabWinId, subject, tabIds } of bySubject.values()) {
      if (tabIds.length === 0) continue;
      const existingGroupId = existingGroupsByKey.get(`${tabWinId}:${subject.trim().toLowerCase()}`);
      try {
        if (existingGroupId !== undefined) {
          await chrome.tabs.group({ groupId: existingGroupId, tabIds });
        } else {
          const color = TAB_GROUP_COLORS[colorIdx % TAB_GROUP_COLORS.length];
          colorIdx++;
          const groupId = await chrome.tabs.group({ tabIds });
          if (chrome.tabGroups && typeof chrome.tabGroups.update === 'function') {
            await chrome.tabGroups.update(groupId, {
              title: subject,
              color
            });
          }
        }
        groupsCreated++;
        tabsGrouped += tabIds.length;
      } catch {
        continue;
      }
    }

    await reconcileFolderMetadata().catch(() => null);
    const message =
      groupsCreated > 0
        ? `Organized ${tabsGrouped} loose tab${tabsGrouped === 1 ? '' : 's'} into ${groupsCreated} smart folder${groupsCreated === 1 ? '' : 's'}`
        : 'No tabs clearly belonged together.';
    return { ok: true, groupsCreated, tabsGrouped, message };
  } catch (err) {
    return { ok: false, error: String(err), message: 'Could not tidy tabs in this window.' };
  }
}

async function getEnrichedOpenTabs(windowId = null) {
  // Reconcile folder IDs, nesting, icons, and Spaces first so restarts/re-enables never drop hierarchy
  await reconcileFolderMetadata().catch(() => null);

  const scopedWindowId = Number.isInteger(windowId) ? windowId : null;
  const tabs = await chrome.tabs.query(scopedWindowId !== null ? { windowId: scopedWindowId } : {});
  tabs.sort((a, b) => {
    if (scopedWindowId === null && a.windowId !== b.windowId) {
      return (a.windowId ?? 0) - (b.windowId ?? 0);
    }
    return (a.index ?? 0) - (b.index ?? 0);
  });
  const [storedMeta, recentStored, spacesState] = await Promise.all([
    chrome.storage.local.get({
      [FOLDER_PARENT_KEY]: {},
      [TAB_SPACES_KEY]: {},
      [GROUP_SPACES_KEY]: {},
      [PINNED_ORIGINS_KEY]: {},
      [CUSTOM_TITLES_KEY]: {},
      [FOLDER_ICONS_KEY]: {},
      [TAB_META_SNAPSHOT_KEY]: {}
    }),
    chrome.storage.session.get(RECENT_TABS_KEY),
    getSpacesState()
  ]);
  const folderParents = storedMeta[FOLDER_PARENT_KEY] || {};
  const tabSpaces = storedMeta[TAB_SPACES_KEY] || {};
  const groupSpaces = storedMeta[GROUP_SPACES_KEY] || {};
  const pinnedOrigins = storedMeta[PINNED_ORIGINS_KEY] || {};
  const customTitles = storedMeta[CUSTOM_TITLES_KEY] || {};
  const folderIcons = storedMeta[FOLDER_ICONS_KEY] || {};
  const tabMetaByUrl = storedMeta[TAB_META_SNAPSHOT_KEY] || {};
  const recentByWindow = recentStored[RECENT_TABS_KEY] || {};
  const validSpaceIds = new Set(spacesState.spaces.map((s) => s.id));
  const defaultSpaceId = spacesState.spaces[0]?.id || 'default';
  const groupMap = new Map();
  if (chrome.tabGroups && typeof chrome.tabGroups.query === 'function') {
    try {
      const groups = await chrome.tabGroups.query(scopedWindowId !== null ? { windowId: scopedWindowId } : {});
      for (const g of groups) {
        groupMap.set(g.id, { title: g.title || 'Folder', color: g.color || 'grey', collapsed: g.collapsed });
      }
    } catch {
      // Ignore tabGroups errors if unsupported in popup windows
    }
  }

  let metaDirty = false;
  const enriched = [];

  for (const t of tabs) {
    const tKey = String(t.id);
    const normUrl = normalizeUrlForMatch(t.url);
    const savedTabMeta = normUrl ? tabMetaByUrl[normUrl] : null;

    // Restore per-tab custom title, pinned origin, and Space after browser restart (new tabIds)
    if (!customTitles[tKey] && savedTabMeta?.customTitle) {
      customTitles[tKey] = savedTabMeta.customTitle;
      metaDirty = true;
    }
    if (t.pinned) {
      if (!pinnedOrigins[tKey]) {
        pinnedOrigins[tKey] = savedTabMeta?.pinnedOriginUrl || t.url || '';
        metaDirty = true;
      }
    }
    if (t.groupId < 0 && !tabSpaces[tKey] && savedTabMeta?.spaceId && validSpaceIds.has(savedTabMeta.spaceId)) {
      tabSpaces[tKey] = savedTabMeta.spaceId;
      metaDirty = true;
    }

    // Keep URL-keyed durable tab metadata fresh
    if (normUrl && (customTitles[tKey] || t.pinned || (tabSpaces[tKey] && tabSpaces[tKey] !== defaultSpaceId))) {
      const prev = tabMetaByUrl[normUrl] || {};
      const nextEntry = {
        customTitle: customTitles[tKey] || '',
        pinnedOriginUrl: t.pinned ? (pinnedOrigins[tKey] || t.url || '') : (prev.pinnedOriginUrl || ''),
        spaceId: tabSpaces[tKey] || prev.spaceId || defaultSpaceId,
        updatedAt: Date.now()
      };
      if (
        prev.customTitle !== nextEntry.customTitle ||
        prev.pinnedOriginUrl !== nextEntry.pinnedOriginUrl ||
        prev.spaceId !== nextEntry.spaceId
      ) {
        tabMetaByUrl[normUrl] = nextEntry;
        metaDirty = true;
      }
    }

    const groupInfo =
      t.groupId && t.groupId > -1
        ? groupMap.get(t.groupId) || null
        : null;
    const rawSpaceId =
      (t.groupId >= 0 && groupSpaces[String(t.groupId)]) ||
      tabSpaces[tKey] ||
      defaultSpaceId;
    const assignedSpaceId = validSpaceIds.has(rawSpaceId) ? rawSpaceId : defaultSpaceId;
    enriched.push({
      id: t.id,
      windowId: t.windowId,
      index: t.index,
      title: customTitles[tKey] || t.title || 'Untitled',
      originalTitle: t.title || 'Untitled',
      customTitle: customTitles[tKey] || '',
      url: t.url || '',
      favIconUrl: t.favIconUrl || '',
      active: Boolean(t.active),
      status: t.status || 'complete',
      recentIndex: (recentByWindow[String(t.windowId)] || []).indexOf(t.id),
      pinned: Boolean(t.pinned),
      pinnedOriginUrl: t.pinned ? (pinnedOrigins[tKey] || t.url || '') : '',
      audible: Boolean(t.audible),
      muted: Boolean(t.mutedInfo?.muted),
      groupId: t.groupId ?? -1,
      groupTitle: groupInfo ? groupInfo.title : null,
      groupColor: groupInfo ? groupInfo.color : null,
      folderIcon: t.groupId >= 0 ? (folderIcons[String(t.groupId)] || '') : '',
      parentGroupId: t.groupId >= 0 ? Number(folderParents[String(t.groupId)] ?? -1) : -1,
      spaceId: assignedSpaceId
    });
  }

  if (metaDirty) {
    const entries = Object.entries(tabMetaByUrl);
    if (entries.length > 300) {
      entries.sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0));
      for (const [urlKey] of entries.slice(300)) delete tabMetaByUrl[urlKey];
    }
    chrome.storage.local.set({
      [PINNED_ORIGINS_KEY]: pinnedOrigins,
      [CUSTOM_TITLES_KEY]: customTitles,
      [TAB_SPACES_KEY]: tabSpaces,
      [TAB_META_SNAPSHOT_KEY]: tabMetaByUrl
    }).catch(() => {});
  }

  return enriched;
}

function buildExtensionBadgeDataUrl(name, id) {
  const palette = ['#5e5ce6', '#0ea5e9', '#10b981', '#f59e0b', '#ec4899', '#8b5cf6', '#ef4444'];
  let hash = 0;
  const seed = id || name || 'ext';
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  const bg = palette[hash % palette.length];
  const clean = (name || 'E').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  const initials = clean.slice(0, 2) || 'EX';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="${bg}"/><text x="16" y="20.5" text-anchor="middle" fill="#ffffff" font-family="-apple-system,BlinkMacSystemFont,sans-serif" font-size="13" font-weight="700">${initials}</text></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

const realExtIconMemoryCache = new Map();
const KNOWN_EXTENSION_ICONS = {
  degmhkcaeoamggineifpdgneflgajiog:
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAIAAADYYG7QAAAAAXNSR0IArs4c6QAAAERlWElmTU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAMKADAAQAAAABAAAAMAAAAADbN2wMAAAHr0lEQVRYCe2Yy3IbNxBFZ4DB8CHKlvVKlTdZ2H/gf/JXe+kqZyGVk+hFzgPIuWgSYchYzsTKLigbbGAa3Re3G40Z1R8/fqz+cRvH0TlX13VKaRiGL1++fPr06Zeb22qMVR1dVVdVpKU4oNA0zc6wS5Lcdpj6IqcyWVWYRaGs2So//4MP/KHjvX94eLi9vf369SsosYW3McUqjkDxoHYOYWeNJTy3nrmMLOWedSZIdSIgoMxms77vEUBwf38Pmq7rGgdhEfc0TAKlAkxdMbcDxG+WM0QA5/kMKGrFdlhLZwJDFi/WGElPT0+QxNCgWK89ZgWUYTG7MH8pM4FLl2JxWugRUYmu/vNZtvRs17btZrPBUwgBYh4fH0kjc6+QOYCKATzjtXY1BMVhRKFpWuDGsQpNM5/P2+YVWAW39igxn6qxiulp8ziMfQH7LJbdQ8s7Wc8NwZ5kehQ1hujk5skm34TsOgirq0BzcnJy8frnnGNZU6hZNsLbkIbffv91AiDcmEvAwBP0IDBDXOiV6lWdUMKR0hOSPLP9mDZKu2rRLk5fnV9dXs+bc7S8gjTScQ58PZKHtU+zdkoO2e7pcQ8g2hbQDqgQK4EqMOZk0rGKla8r533TLl4tVm+Wq/P4FIRi0OmKSWhqSkadCPLZ6WICQyIjN/Gxa5kWmIGQTE2qoU+jhnFo2/l8sVzMVqGZIYfZctOl4Eh2DHHA6KkgzKTGA2ucL8K/BGSY6I2wHXmcZ5LCuRBm8+Xp6k0I7Wy+mrcnSqa6xf8QXbBz7sQjR6HxYIrBR+eJdDcBEKRkgtSBoDSYpzDbqQYiCbuYn5y+Pju/uPYe761PTayaumqUy5UfOwIEPVR25XJdDYqaGzykpimnzPgAh8EyQMjEzyojM0TVN81sMT9dvfZtaMOSfxT2cahHSsQYh5jEAQmjRHawIpR+AGnwBNJPYIgDXDDZEQMNqV1DvnecN3I4UVlI4uBnqyWZ7MmdOcCW1JtuPVBLh24cQqjSCBmxHgkbGcVFqMOq6si5++FmKDGU67LM5bs0UkiD3WoqNTScidDdvy3RxB+O2JJzDUoTGPom8lIP8+2IUbKN0x8aH1ofgid3dLVxkJq+gpY4kECkv3rY0Q502gAGYy8BCItKd4xTX8jPfug3XbeOQ6d4BHKlAZCqH+WH3qsMcfcScNhCRbw5SigJ9hKAHMYgQDzp+KVh7Nabp4fHx/auD13frYNvqZWRvKNi69KFMO64PscYNtPAwUhx3fXcHy/DEDmJS/FeydUIP08P94Sq1lGn0EAiScJzhc91wOfMDy52LnWeI8f5TzDMEXkBQCol1N0UXQP7mFUhGDabPgReAgQz1y+wcuw43z2lUwU1cp1RkCjbiXdIXkqa5mUAYRuTNE6Zb77zqJ/548dCbmCpCo3rBrcX9xSxpnGBRpUuna+yoTiwhu+oO9NMYwgKZgG8EcLAhydQPRURVivckegIzDkQDj9AzDqhRlPEl9vJKAMEYdQihoj7ClV55GU4DhGOdCC38ftPpRztHE+1YDSQzGUycGKq+6wzo2Ocx7wXIbgIg7WAPSjYnWNDNPBuVaRUcpqiC5JEqITvAt/R0v2szxMrWFgt6atDSdIZscbFVoEjQjrdNbvN7HOFAtlkEyTk4KEtWs9uCIqa8msCQGaXfd8wQUmBE8/qPhCMHGpqhyY63V4sUKX9Ck6PPEotYtoA8AdBuQ7Jx3HhagCIbILIeTVsocIAhdQpDpLg2kQO6szgB0G6Jfs03nuQMB7o1dJ6VNLsqABrUeKNAhcsih4f3SQaaZxlJpYTLS2RU7UUu1y2Cv4QSoEaSvKKQucF3YQhtbUZoMtQMh24CQ9RZPlvpMcqrxXK5pCbZxzXvgcaCDpt2r8+RUXeUHGpG+BRTx0Vm6WLfKTsc5XcCINaQBzQAmVFkBJNxZkbLDEXSlrCH46cFQRFMZwIgsZ29ggMBbvjU51sWBAxphsx63EAnPfPWm1p5WnAUwR5NA2SU0PM1TchWq9V6vTagTGIao7QMT2+3tPLHCYNV+oKjCNhBngAIN3jFBz1RWCwWALq5ucEKIMxcsY5gnAGIVLN5A3qsub9qAiBw0OxyxTQf6mdnZ8AiavgAqIEwr0BE2YDS7wMqw30cyMyz1sr2waO/H7IAH6yxx0D5KTcyiXziEfOGBgFlmmnapC1ksgyPBfQnAIKGfRMwdHFxcX19TQkAkPkzTAWQYQIrIabt78ew7vemMCFkLCAhjAk8Gb73798z+fnzZ765wAQyZTJvolkwfAbL+n0EB7Ll1gRArMfoPhMmv3v3DrYIHH/hAxb4DjRZRSvui4UyY4Lp+A8fPhw8+NaQBce2mCGZAEQVQLBkYpJmATLZemaOJ4uCPf1RhkAJJUB5+/Yth+7y8vLu7o6/h3L07DwSiEIPvtltGR7s3J5OA3RggiFWlK5eHzrIUHV1dUUOgcaK+H8IyHawj8lm2DEImIdzkNEzYzgQrNmqYwv71kyewFBxX6zgDNnQ8BQ09AxBQwMZT5mhmaYtZFgs7AumMw0Qaw6sY5E6VNKFoelw6ArQA6/PAOLRBEBset90kXGMIZrNmGBomNnnxhSOZ4opHk2o1GXZfyr8D+h79P4B8r1lUYm6jrMAAAAASUVORK5CYII=',
  ghbmnnjooekpmoecnnnilnnbdlolhkhi:
    'data:image/png;base64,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',
  gmloihcgbhbonllenincdakeijmikcne:
    'data:image/png;base64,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',
  hkgfoiooedgoejojocmhlaklaeopbecg:
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAMAAACdt4HsAAAAA3NCSVQICAjb4U/gAAAAP1BMVEVHcEz///////8AAAD////////////////////////BwcGCgoLKysrGxsa2trbU1NRDQ0NlZWWamprMzMxHcEwZSsnNAAAAFXRSTlMABf//3YVAVOmK/////////////wAgUrRDAAAAs0lEQVRYhe2X2Q6DIBBF8SLKUsHl//+1irFPpHGYNrXtnCde7glLMrkoJVyE3rUg07r+yBt6esfseQfEUZMZI+Dy/oGJHt+YgO0UFnNdXusZVqkGqM1rDTSqw1AvGNCtV+DzOt1IpBzy6yUcAuoTiuDKAssWnJ0M7xNwj3CavxHEUCASBKE0hoIIRCCCLxQkXyARBE/4RcEykFgeAnbNYxdNdtXll21O3Tev+XDwvzzCp7kD788qqx2w2hwAAAAASUVORK5CYII='
};

async function fetchUrlAsDataUri(url) {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error('HTTP ' + resp.status);
  const blob = await resp.blob();
  const buf = await blob.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return `data:${blob.type || 'image/png'};base64,${btoa(binary)}`;
}

async function resolveExtensionIconDataUrl(ext) {
  if (!ext || !ext.id) return buildExtensionBadgeDataUrl('Ext', 'ext');

  if (realExtIconMemoryCache.has(ext.id)) {
    return realExtIconMemoryCache.get(ext.id);
  }

  // 1. Self extension icon
  if (ext.id === chrome.runtime.id) {
    try {
      const dataUri = await fetchUrlAsDataUri(chrome.runtime.getURL('icons/icon-48.png'));
      realExtIconMemoryCache.set(ext.id, dataUri);
      return dataUri;
    } catch {
      // Fall through
    }
  }

  // 2. Known official developer extension icons (DesignOS, Google Docs Offline, QR Code Reader, Picture-in-Picture, etc.)
  if (KNOWN_EXTENSION_ICONS[ext.id]) {
    realExtIconMemoryCache.set(ext.id, KNOWN_EXTENSION_ICONS[ext.id]);
    return KNOWN_EXTENSION_ICONS[ext.id];
  }
  if (/designos/i.test(ext.name || '')) {
    const icon = KNOWN_EXTENSION_ICONS.degmhkcaeoamggineifpdgneflgajiog;
    realExtIconMemoryCache.set(ext.id, icon);
    return icon;
  }

  // 3. Check persistent storage cache
  try {
    const cacheKey = `extIcon_${ext.id}`;
    const stored = await chrome.storage.local.get(cacheKey);
    if (stored && stored[cacheKey]) {
      realExtIconMemoryCache.set(ext.id, stored[cacheKey]);
      return stored[cacheKey];
    }
  } catch {
    // Ignore storage read error
  }

  return buildExtensionBadgeDataUrl(ext.shortName || ext.name, ext.id);
}

async function getInstalledExtensionsList() {
  if (!chrome.management || typeof chrome.management.getAll !== 'function') {
    return [];
  }
  try {
    const all = await chrome.management.getAll();
    const enabledExts = all.filter((item) => item.enabled && item.type === 'extension');
    const result = [];
    for (const ext of enabledExts.slice(0, 8)) {
      const iconDataUrl = await resolveExtensionIconDataUrl(ext);
      result.push({
        id: ext.id,
        name: ext.shortName || ext.name,
        fullName: ext.name,
        optionsUrl: ext.optionsUrl || '',
        isSelf: ext.id === chrome.runtime.id,
        iconDataUrl
      });
    }
    return result;
  } catch {
    return [];
  }
}

// Listen for global keyboard shortcuts defined in manifest.json
chrome.commands.onCommand.addListener(async (command) => {
  try {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!activeTab || !activeTab.id) return;

    if (command === 'toggle-frameless-window') {
      await toggleFramelessWindow(activeTab);
      return;
    }

    const { enabled = false } = await chrome.storage.sync.get({ enabled: false });
    const activeWindow = await chrome.windows.get(activeTab.windowId);
    if (!enabled || activeWindow.state !== 'fullscreen' || !await isArcflowActive()) return;

    if (command === 'toggle-sidebar') {
      await sendToTabWithInjectionFallback(activeTab, {
        type: 'DIA_TOGGLE_SIDEBAR'
      });
      return;
    }

    if (command === 'copy-current-url') {
      await sendToTabWithInjectionFallback(activeTab, {
        type: 'DIA_COPY_CURRENT_URL',
        format: 'url'
      });
      return;
    }

    const mode = command === 'open-url-bar' ? 'url' : 'command';
    await sendToTabWithInjectionFallback(activeTab, {
      type: 'DIA_TOGGLE_COMMAND_BAR',
      mode
    });
  } catch (err) {
    console.error('[Arcflow] Command error:', err);
  }
});

// Broadcast window fullscreen state changes to active tab
chrome.windows.onBoundsChanged.addListener(async (win) => {
  try {
    const isFullscreen = win.state === 'fullscreen';
    const session = await chrome.storage.session.get([
      'arcFullscreenWindowId',
      'arcSetupWindowId',
      'arcflowGlowPendingWindowId',
      'arcflowGlowPendingAt'
    ]);
    if (isFullscreen && session.arcSetupWindowId === win.id && session.arcFullscreenWindowId !== win.id) {
      await chrome.storage.session.set({ arcFullscreenWindowId: win.id });
    }
    if (!isFullscreen && session.arcFullscreenWindowId === win.id) {
      await chrome.storage.session.remove([
        'arcFullscreenWindowId',
        'arcSetupWindowId',
        'arcflowActivated',
        'arcflowWelcomeWindowId',
        'arcflowGlowPendingWindowId',
        'arcflowGlowPendingAt'
      ]);
      await chrome.storage.sync.set({ enabled: false });
      await chrome.storage.local.set({ enabled: false, [EXPLICIT_ACTIVE_KEY]: false });
    }
    const activeFullscreen = isFullscreen && await isArcflowActive();
    const glowFresh = Date.now() - Number(session.arcflowGlowPendingAt || 0) < 15000;
    const playFullscreenGlow =
      activeFullscreen && session.arcflowGlowPendingWindowId === win.id && glowFresh;
    const tabs = await chrome.tabs.query({ active: true, windowId: win.id });
    for (const tab of tabs) {
      if (tab.id) {
        await notifyWindowMode(tab.id, win.id, { playFullscreenGlow });
      }
    }
  } catch {
    // Ignore transient window lookup errors
  }
});

async function getActiveDownloadsSummary() {
  try {
    const items = await chrome.downloads.search({ state: 'in_progress', limit: 10 });
    return items.map(({ id, filename, bytesReceived, totalBytes, paused, startTime, estimatedEndTime }) => ({
      id,
      filename: filename || 'Downloading…',
      bytesReceived: Number(bytesReceived || 0),
      totalBytes: Number(totalBytes || 0),
      paused: Boolean(paused),
      startTime,
      estimatedEndTime
    }));
  } catch {
    return [];
  }
}

async function buildSidebarPayload(activeTabId = null, windowId = null) {
  let targetWindowId = Number.isInteger(windowId) ? windowId : null;
  if (targetWindowId === null && Number.isInteger(activeTabId)) {
    try {
      const tab = await chrome.tabs.get(activeTabId);
      if (Number.isInteger(tab?.windowId)) targetWindowId = tab.windowId;
    } catch {
      // Ignore lookup failure
    }
  }
  const tabs = await getEnrichedOpenTabs(targetWindowId);
  const [spacesState, favorites, archive, activeDownloads, collapsedFolders, sidebarScrollTop] = await Promise.all([
    getSpacesState(),
    getFavoritesList(),
    getArchiveList(),
    getActiveDownloadsSummary(),
    getCollapsedFoldersList(),
    getSidebarScrollTop(targetWindowId)
  ]);
  const resolvedActiveTabId =
    tabs.find((t) => t.active)?.id ?? activeTabId ?? null;
  return {
    tabs,
    activeTabId: resolvedActiveTabId,
    windowId: targetWindowId,
    spaces: spacesState.spaces,
    activeSpaceId: spacesState.activeSpaceId,
    favorites,
    archiveCount: archive.length,
    activeDownloads,
    collapsedFolders,
    sidebarScrollTop
  };
}

const recentLocalFolderToggle = new Map();
const pendingWindowBroadcasts = new Map();

async function dispatchTabsUpdatedNow(targetWindowId = null, options = {}) {
  try {
    const { enabled = false } = await chrome.storage.sync.get({ enabled: false });
    if (!enabled || !await isArcflowActive()) return;
    const scopedWinId = Number.isInteger(targetWindowId) ? targetWindowId : null;
    const excludeTabId = Number.isInteger(options?.excludeTabId) ? options.excludeTabId : null;
    const activeOnly = options?.activeOnly !== false;
    const query = scopedWinId !== null
      ? (activeOnly ? { windowId: scopedWinId, active: true } : { windowId: scopedWinId })
      : (activeOnly ? { active: true } : {});
    const targetTabs = await chrome.tabs.query(query);
    const tabsByWindow = new Map();
    for (const tab of targetTabs) {
      if (!Number.isInteger(tab.windowId)) continue;
      if (!tabsByWindow.has(tab.windowId)) tabsByWindow.set(tab.windowId, []);
      tabsByWindow.get(tab.windowId).push(tab);
    }
    for (const [winId, winTabs] of tabsByWindow.entries()) {
      const injectableTabs = winTabs.filter((t) => {
        const u = t.url || t.pendingUrl || '';
        return (
          t.id &&
          t.id !== excludeTabId &&
          !t.discarded &&
          (isInjectableUrl(u) || isMessageableExtensionPage(u))
        );
      });
      if (!injectableTabs.length) continue;
      const winActiveTab = winTabs.find((t) => t.active);
      const payload = await buildSidebarPayload(winActiveTab?.id ?? null, winId);
      await Promise.all(
        injectableTabs.map((tab) =>
          sendToTabWithInjectionFallback(tab, {
            type: 'DIA_TABS_UPDATED',
            ...payload
          })
        )
      );
    }
  } catch {
    // Ignore transient broadcast errors
  }
}

function broadcastTabsUpdated(targetWindowId = null, options = {}) {
  if (options?.immediate) {
    return dispatchTabsUpdatedNow(targetWindowId, options);
  }
  const key = Number.isInteger(targetWindowId) ? String(targetWindowId) : 'all';
  const existing = pendingWindowBroadcasts.get(key);
  if (existing) {
    clearTimeout(existing.timer);
    if (!options?.excludeTabId) existing.options.excludeTabId = null;
  }
  return new Promise((resolve) => {
    const entry = existing || { options: { ...options }, resolvers: [] };
    entry.resolvers.push(resolve);
    entry.timer = setTimeout(async () => {
      pendingWindowBroadcasts.delete(key);
      await dispatchTabsUpdatedNow(targetWindowId, entry.options);
      for (const r of entry.resolvers) r();
    }, 55);
    pendingWindowBroadcasts.set(key, entry);
  });
}

chrome.tabs.onCreated.addListener(async (tab) => {
  try {
    if (tab?.id) {
      const { activeSpaceId } = await getSpacesState();
      const stored = await chrome.storage.local.get({ [TAB_SPACES_KEY]: {} });
      const tabSpaces = stored[TAB_SPACES_KEY] || {};
      if (!tabSpaces[String(tab.id)]) {
        tabSpaces[String(tab.id)] = activeSpaceId;
        await chrome.storage.local.set({ [TAB_SPACES_KEY]: tabSpaces });
      }
      await touchTabLastActive(tab.id);
    }
  } catch {
    // Ignore transient errors
  }
  broadcastTabsUpdated(tab?.windowId);
});
chrome.tabs.onRemoved.addListener(async (tabId, removeInfo) => {
  lastAutoReloadByTab.delete(tabId);
  chrome.storage.session.remove(`arcRecovery:${tabId}`).catch(() => {});
  chrome.storage.session.remove(`arcSettingsToken:${tabId}`).catch(() => {});
  // Preserve all folder & tab metadata when a window is closing or Chrome is quitting
  if (removeInfo?.isWindowClosing) {
    if (Number.isInteger(removeInfo.windowId)) {
      closingWindowIds.add(removeInfo.windowId);
      setTimeout(() => closingWindowIds.delete(removeInfo.windowId), 5000);
    }
    return;
  }
  try {
    const stored = await chrome.storage.local.get({
      [TAB_SPACES_KEY]: {},
      [PINNED_ORIGINS_KEY]: {},
      [CUSTOM_TITLES_KEY]: {},
      [TAB_LAST_ACTIVE_KEY]: {}
    });
    const key = String(tabId);
    delete stored[TAB_SPACES_KEY][key];
    delete stored[PINNED_ORIGINS_KEY][key];
    delete stored[CUSTOM_TITLES_KEY][key];
    delete stored[TAB_LAST_ACTIVE_KEY][key];
    await chrome.storage.local.set(stored);
  } catch {
    // Ignore cleanup errors
  }
  broadcastTabsUpdated(removeInfo?.windowId);
});
chrome.tabGroups?.onRemoved?.addListener((group) => {
  if (!group || !Number.isInteger(group.id)) return;
  const groupId = group.id;
  const winId = group.windowId;
  // Delay slightly and verify the window is still open so closing a window or quitting Chrome
  // NEVER deletes saved folder nesting, custom icons, or Space assignments.
  setTimeout(async () => {
    try {
      if (Number.isInteger(winId)) {
        if (closingWindowIds.has(winId)) return;
        const win = await chrome.windows.get(winId).catch(() => null);
        if (!win) return;
      }
      await reconcileFolderMetadata({ removedGroupId: groupId });
      await broadcastTabsUpdated(winId);
    } catch {
      // Ignore transient teardown errors
    }
  }, 320);
});
chrome.tabGroups?.onUpdated?.addListener(async (group) => {
  let excludeTabId = null;
  try {
    if (group && Number.isInteger(group.id) && typeof group.collapsed === 'boolean') {
      const suppressedAt = suppressedNativeGroupUpdates.get(group.id) || 0;
      if (Date.now() - suppressedAt < 900) {
        suppressedNativeGroupUpdates.delete(group.id);
        return;
      }
      await setFolderCollapsedInStorage(`group-${group.id}`, group.collapsed);
      const recent = recentLocalFolderToggle.get(group.id);
      if (recent && Date.now() - recent.at < 450) {
        excludeTabId = recent.tabId;
      }
    }
    await reconcileFolderMetadata().catch(() => null);
  } catch {
    // Ignore sync errors
  }
  broadcastTabsUpdated(group?.windowId, excludeTabId ? { excludeTabId } : {});
});
chrome.tabs.onActivated.addListener(async (activeInfo) => {
  // Ensure existing or discarded tabs immediately receive injection + window state + fresh sidebar state
  await notifyWindowMode(activeInfo.tabId, activeInfo.windowId);
  void touchTabLastActive(activeInfo.tabId);
  try {
    const { spaces, activeSpaceId } = await getSpacesState();
    const space = spaces.find((s) => s.id === activeSpaceId);
    if (space && space.lastActiveTabId !== activeInfo.tabId) {
      space.lastActiveTabId = activeInfo.tabId;
      await chrome.storage.local.set({ [SPACES_KEY]: spaces });
    }
  } catch {
    // Ignore
  }
  recordRecentTab(activeInfo).finally(() =>
    broadcastTabsUpdated(activeInfo?.windowId, { immediate: true })
  );
});
chrome.tabs.onMoved.addListener((_tabId, moveInfo) => { broadcastTabsUpdated(moveInfo?.windowId); });
chrome.tabs.onAttached?.addListener((_tabId, attachInfo) => { broadcastTabsUpdated(attachInfo?.newWindowId); });
chrome.tabs.onDetached?.addListener((_tabId, detachInfo) => { broadcastTabsUpdated(detachInfo?.oldWindowId); });
chrome.windows.onRemoved?.addListener(async (windowId) => {
  closingWindowIds.add(windowId);
  setTimeout(() => closingWindowIds.delete(windowId), 5000);
  try {
    const stored = await chrome.storage.session.get({ [SIDEBAR_SCROLL_KEY]: {} });
    const byWindow = stored[SIDEBAR_SCROLL_KEY] || {};
    if (String(windowId) in byWindow) {
      delete byWindow[String(windowId)];
      await chrome.storage.session.set({ [SIDEBAR_SCROLL_KEY]: byWindow });
    }
  } catch {
    // Ignore cleanup errors
  }
});
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.pinned === true && tab?.url) {
    try {
      const stored = await chrome.storage.local.get({ [PINNED_ORIGINS_KEY]: {} });
      const origins = stored[PINNED_ORIGINS_KEY] || {};
      origins[String(tabId)] = tab.url;
      await chrome.storage.local.set({ [PINNED_ORIGINS_KEY]: origins });
    } catch {
      // Ignore
    }
  } else if (changeInfo.pinned === false) {
    try {
      const stored = await chrome.storage.local.get({ [PINNED_ORIGINS_KEY]: {} });
      const origins = stored[PINNED_ORIGINS_KEY] || {};
      delete origins[String(tabId)];
      await chrome.storage.local.set({ [PINNED_ORIGINS_KEY]: origins });
    } catch {
      // Ignore
    }
  }
  if (changeInfo.status === 'complete' && tab?.active && Number.isInteger(tab.windowId)) {
    void notifyWindowMode(tabId, tab.windowId);
  }
  if (
    changeInfo.title ||
    changeInfo.status === 'complete' ||
    changeInfo.pinned !== undefined ||
    changeInfo.favIconUrl ||
    changeInfo.audible !== undefined ||
    changeInfo.mutedInfo !== undefined ||
    changeInfo.groupId !== undefined
  ) {
    broadcastTabsUpdated(tab?.windowId);
  }
});
chrome.downloads?.onCreated?.addListener(() => { broadcastTabsUpdated(); });
chrome.downloads?.onChanged?.addListener(() => { broadcastTabsUpdated(); });

// Push window & sidebar state as soon as a waking/reloading tab commits its main document
chrome.webNavigation?.onCommitted?.addListener((details) => {
  if (!details || details.frameId !== 0 || !isInjectableUrl(details.url)) return;
  void (async () => {
    try {
      const { enabled = false } = await chrome.storage.sync.get({ enabled: false });
      if (!enabled || !await isArcflowActive()) return;
      const tab = await chrome.tabs.get(details.tabId).catch(() => null);
      if (!tab || !tab.active || !Number.isInteger(tab.windowId)) return;
      await notifyWindowMode(tab.id, tab.windowId);
      await broadcastTabsUpdated(tab.windowId, { immediate: true });
    } catch {
      // Ignore transient navigation errors
    }
  })();
});

// Chrome's own network error pages cannot host the injected Arc interface.
// Recover main-frame network failures in an active Arc window to Arcflow's recovery screen.
const IGNORED_NAVIGATION_ERRORS = new Set([
  'net::ERR_ABORTED',
  'net::ERR_BLOCKED_BY_CLIENT',
  'net::ERR_INVALID_AUTH_CREDENTIALS'
]);
chrome.webNavigation.onErrorOccurred.addListener((details) => {
  // Ignore navigation metadata unless Arcflow is enabled by the user.
  chrome.storage.sync.get({ enabled: false }).then(({ enabled }) => {
    const errCode = String(details?.error || '');
    if (
      !enabled ||
      details.frameId !== 0 ||
      !isInjectableUrl(details.url) ||
      !errCode.startsWith('net::ERR_') ||
      IGNORED_NAVIGATION_ERRORS.has(errCode)
    ) {
      return;
    }
    setTimeout(async () => {
      try {
        const [settings, tab, frame] = await Promise.all([
          chrome.storage.sync.get({ enabled: false }),
          chrome.tabs.get(details.tabId),
          chrome.webNavigation.getFrame({ tabId: details.tabId, frameId: 0 })
        ]);
        if (!settings.enabled || !frame?.errorOccurred || frame.url !== details.url) return;
        const win = await chrome.windows.get(tab.windowId);
        if (win.state !== 'fullscreen' || !await isArcflowActive()) return;
        const key = `arcRecovery:${details.tabId}`;
        await chrome.storage.session.set({ [key]: { url: details.url, error: details.error } });
        // Recheck after asynchronous work so a newer navigation is never replaced.
        const current = await chrome.webNavigation.getFrame({ tabId: details.tabId, frameId: 0 });
        if (!current?.errorOccurred || current.url !== details.url) return;
        await chrome.tabs.update(details.tabId, { url: chrome.runtime.getURL('newtab/recovery.html?recovery=1') });
      } catch {
        // The tab or window may have closed or navigated while the error was handled.
      }
    }, 350);
  }).catch(() => {});
});

// Message router for content scripts, navigation recovery, and popup UI
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return false;

  if (message.type === 'ARC_SETTINGS_TOKEN') {
    (async () => {
      try {
        if (!sender.tab?.id || sender.frameId !== 0 || typeof message.token !== 'string' || !/^[a-f0-9]{64}$/.test(message.token)) throw new Error('Invalid request');
        await chrome.storage.session.set({ [`arcSettingsToken:${sender.tab.id}`]: message.token });
        sendResponse({ ok: true });
      } catch { sendResponse({ ok: false }); }
    })();
    return true;
  }
  if (message.type === 'ARC_SETTINGS_VERIFY') {
    (async () => {
      try {
        if (!sender.tab?.id || !sender.frameId || !sender.url?.startsWith(chrome.runtime.getURL('popup/embedded.html'))) throw new Error('Invalid frame');
        const key = `arcSettingsToken:${sender.tab.id}`;
        const stored = await chrome.storage.session.get(key);
        const ok = typeof message.token === 'string' && stored[key] === message.token;
        if (ok) await chrome.storage.session.remove(key);
        sendResponse({ ok });
      } catch { sendResponse({ ok: false }); }
    })();
    return true;
  }

  if (message.type === 'DIA_ACTIVATE_ARC') {
    (async () => {
      try {
        const win = Number.isInteger(message.windowId)
          ? await chrome.windows.get(message.windowId)
          : await chrome.windows.getLastFocused();
        if (win.state === 'fullscreen') {
          sendResponse({ ok: false, error: 'Exit full screen to activate Arcflow.' });
          return;
        }
        if (win.type !== 'normal') throw new Error('Open a normal Chrome window to enter full screen.');
        await chrome.storage.sync.set({ enabled: true, activationMode: 'fullscreen' });
        await chrome.storage.local.set({ enabled: true, [EXPLICIT_ACTIVE_KEY]: true });
        await chrome.storage.session.set({ arcSetupWindowId: win.id });
        await chrome.windows.update(win.id, { state: 'fullscreen' });
        const [activeTab] = await chrome.tabs.query({ active: true, windowId: win.id });
        const googleUrl = 'https://www.google.com/';
        const activeUrl = activeTab?.pendingUrl || activeTab?.url;
        if (!activeTab) {
          await chrome.tabs.create({ windowId: win.id, url: googleUrl });
        } else if (['chrome://newtab/', 'chrome://new-tab-page/', 'about:blank', chrome.runtime.getURL('newtab/newtab.html')].includes(activeUrl)) {
          await chrome.tabs.update(activeTab.id, { url: googleUrl });
        } else if (isInjectableUrl(activeUrl)) {
          await ensureTabInjected(activeTab.id, activeUrl);
        }
        await chrome.storage.session.set({
          arcFullscreenWindowId: win.id,
          arcflowActivated: true,
          arcflowGlowPendingWindowId: win.id,
          arcflowGlowPendingAt: Date.now()
        });
        await reconcileFolderMetadata().catch(() => null);
        const activeTabs = await chrome.tabs.query({ active: true });
        await Promise.all(
          activeTabs
            .filter(tab => tab.id != null)
            .map(tab =>
              notifyWindowMode(tab.id, tab.windowId, {
                playFullscreenGlow: tab.windowId === win.id
              })
            )
        );
        await broadcastTabsUpdated(null, { immediate: true });
        sendResponse({ ok: true });
      } catch (err) {
        await chrome.storage.session.remove([
          'arcFullscreenWindowId',
          'arcSetupWindowId',
          'arcflowActivated',
          'arcflowWelcomeWindowId',
          'arcflowGlowPendingWindowId',
          'arcflowGlowPendingAt'
        ]);
        await chrome.storage.sync.set({ enabled: false });
        await chrome.storage.local.set({ enabled: false, [EXPLICIT_ACTIVE_KEY]: false });
        sendResponse({ ok: false, error: String(err) });
      }
    })(); 
    return true;
  }

  if (message.type === 'DIA_DEACTIVATE_ARC') {
    (async () => {
      try {
        const session = await chrome.storage.session.get('arcFullscreenWindowId');
        await chrome.storage.session.remove(['arcFullscreenWindowId', 'arcSetupWindowId', 'arcflowActivated', 'arcflowWelcomeWindowId']);
        await chrome.storage.sync.set({ enabled: false });
        await chrome.storage.local.set({ enabled: false, [EXPLICIT_ACTIVE_KEY]: false });
        if (session.arcFullscreenWindowId != null) {
          const win = await chrome.windows.get(session.arcFullscreenWindowId).catch(() => null);
          if (win?.state === 'fullscreen') await chrome.windows.update(win.id, { state: 'normal' });
        }
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_GET_WINDOW_STATE') {
    (async () => {
      try {
        const windowId = sender.tab?.windowId;
        const win = windowId
          ? await chrome.windows.get(windowId)
          : await chrome.windows.getCurrent();
        const isFullscreen = win.state === 'fullscreen' && await isArcflowActive();
        let playFullscreenGlow = false;
        if (isFullscreen) {
          const glowSession = await chrome.storage.session.get([
            'arcflowGlowPendingWindowId',
            'arcflowGlowPendingAt'
          ]);
          const fresh = Date.now() - Number(glowSession.arcflowGlowPendingAt || 0) < 15000;
          if (glowSession.arcflowGlowPendingWindowId === win.id && fresh) {
            playFullscreenGlow = true;
            await chrome.storage.session.remove([
              'arcflowGlowPendingWindowId',
              'arcflowGlowPendingAt'
            ]);
          }
        }
        sendResponse({
          isFullscreen,
          isFrameless: win.type === 'popup',
          windowState: win.state,
          windowType: win.type,
          activeTabId: sender.tab?.id ?? null,
          playFullscreenGlow
        });
      } catch {
        sendResponse({ isFullscreen: false, isFrameless: false, windowState: 'normal', windowType: 'normal' });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_GET_OPEN_TABS' || message.type === 'DIA_GET_SIDEBAR_STATE') {
    (async () => {
      try {
        const { enabled = false } = await chrome.storage.sync.get({ enabled: false });
        if (!enabled || !await isArcflowActive()) { sendResponse({ tabs: [] }); return; }
        const reqWindowId = Number.isInteger(message.windowId) ? message.windowId : (sender.tab?.windowId ?? null);
        const payload = await buildSidebarPayload(sender.tab?.id ?? null, reqWindowId);
        sendResponse(payload);
      } catch (err) {
        sendResponse({ tabs: [], error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_SET_FOLDER_COLLAPSED') {
    (async () => {
      try {
        const collapsed = Boolean(message.collapsed);
        const rawGroupId = Number(message.groupId);
        let groupId = Number.isInteger(rawGroupId) && rawGroupId >= 0 ? rawGroupId : -1;
        let folderKey = typeof message.folderKey === 'string' && message.folderKey.trim()
          ? message.folderKey.trim()
          : (groupId >= 0 ? `group-${groupId}` : '');
        if (groupId < 0 && /^group-(\d+)$/.test(folderKey)) {
          groupId = Number(folderKey.slice(6));
        }
        if (!folderKey) throw new Error('Invalid folder key');
        const collapsedFolders = await setFolderCollapsedInStorage(folderKey, collapsed);
        const sourceTabId = sender.tab?.id ?? null;
        if (groupId >= 0) {
          recentLocalFolderToggle.set(groupId, { tabId: sourceTabId, at: Date.now() });
          if (chrome.tabGroups && typeof chrome.tabGroups.update === 'function') {
            const groupTabs = await chrome.tabs.query({ groupId }).catch(() => []);
            const hasActive = groupTabs.some((t) => t.active);
            // Never collapse Chrome's native tabGroup while it holds the active tab (prevents blank viewport in fullscreen)
            if (!collapsed || !hasActive) {
              suppressedNativeGroupUpdates.set(groupId, Date.now());
              await chrome.tabGroups.update(groupId, { collapsed }).catch(() => {});
            }
          }
        }
        await reconcileFolderMetadata().catch(() => null);
        await broadcastTabsUpdated(sender.tab?.windowId ?? null, { excludeTabId: sourceTabId, immediate: true });
        sendResponse({ ok: true, collapsedFolders });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_SET_SIDEBAR_SCROLL') {
    (async () => {
      try {
        const windowId = Number.isInteger(message.windowId) ? message.windowId : sender.tab?.windowId;
        if (!Number.isInteger(windowId)) {
          sendResponse({ ok: false, error: 'Missing windowId' });
          return;
        }
        const scrollTop = await setSidebarScrollTop(windowId, message.scrollTop);
        sendResponse({ ok: true, scrollTop });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_SWITCH_TAB') {
    (async () => {
      try {
        const { tabId, windowId } = message;
        if (!tabId) {
          sendResponse({ ok: false });
          return;
        }
        const targetTab = await chrome.tabs.get(tabId);
        const targetWinId = windowId || targetTab.windowId;
        const wasDiscardedOrUnloaded = Boolean(
          targetTab.discarded ||
          targetTab.status === 'unloaded' ||
          (!targetTab.url && targetTab.pendingUrl)
        );
        const targetUrl = targetTab.url || targetTab.pendingUrl || '';

        // Uncollapse Chrome's native tab group first so activating an old tab inside a folder never renders a blank surface
        await ensureTabGroupExpandedForActiveTab(targetTab);

        await chrome.tabs.update(tabId, { active: true });
        await chrome.windows.update(targetWinId, { focused: true });

        if (wasDiscardedOrUnloaded && isInjectableUrl(targetUrl)) {
          // Give Chrome 180ms to start reloading the discarded/unloaded tab; if it stays unloaded, force reload
          setTimeout(async () => {
            const afterTab = await chrome.tabs.get(tabId).catch(() => null);
            if (!afterTab || !afterTab.active) return;
            if (afterTab.discarded || afterTab.status === 'unloaded') {
              await reloadUnresponsiveTab(tabId, afterTab.url || afterTab.pendingUrl || targetUrl);
              return;
            }
            if (afterTab.status === 'complete') {
              await notifyWindowMode(tabId, targetWinId);
            }
          }, 180);
        } else {
          await notifyWindowMode(tabId, targetWinId);
        }
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_CLOSE_TAB') {
    (async () => {
      try {
        const targetId = message.tabId || sender.tab?.id;
        let winId = sender.tab?.windowId ?? null;
        if (targetId) {
          if (winId === null) {
            const targetTab = await chrome.tabs.get(targetId).catch(() => null);
            if (Number.isInteger(targetTab?.windowId)) winId = targetTab.windowId;
          }
          await chrome.tabs.remove(targetId);
        }
        const tabs = await getEnrichedOpenTabs(winId);
        sendResponse({ ok: true, tabs });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_TOGGLE_PIN_TAB') {
    (async () => {
      try {
        const targetId = message.tabId || sender.tab?.id;
        if (!targetId) {
          sendResponse({ ok: false });
          return;
        }
        const tab = await chrome.tabs.get(targetId);
        const updated = await chrome.tabs.update(targetId, { pinned: !tab.pinned });
        sendResponse({ ok: true, pinned: updated.pinned });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_REOPEN_CLOSED_TAB') {
    (async () => {
      try {
        if (chrome.sessions && typeof chrome.sessions.restore === 'function') {
          await chrome.sessions.restore();
          sendResponse({ ok: true });
        } else {
          sendResponse({ ok: false, error: 'Sessions API unavailable' });
        }
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_GROUP_TABS_BY_DOMAIN') {
    (async () => {
      const result = await groupTabsByDomain(sender.tab?.windowId || message.windowId);
      await broadcastTabsUpdated();
      sendResponse(result);
    })();
    return true;
  }

  if (message.type === 'DIA_TIDY_TABS') {
    (async () => {
      const result = await tidyTabsBySubject(sender.tab?.windowId || message.windowId);
      await broadcastTabsUpdated();
      sendResponse(result);
    })();
    return true;
  }

  if (message.type === 'DIA_RENAME_FOLDER') {
    (async () => {
      try {
        const groupId = Number(message.groupId);
        const title = typeof message.title === 'string' ? message.title.trim() : '';
        if (!Number.isInteger(groupId) || groupId < 0 || !title || title.length > 100) throw new Error('Enter a folder name.');
        await chrome.tabGroups.update(groupId, { title });
        await reconcileFolderMetadata().catch(() => null);
        await broadcastTabsUpdated(sender.tab?.windowId ?? null, { immediate: true });
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_MOVE_TAB_TO_FOLDER') {
    (async () => {
      try {
        const tabId = Number(message.tabId);
        const folderGroupId = Number(message.folderGroupId);
        const targetWindowId = Number(message.windowId);
        if (!Number.isInteger(tabId)) throw new Error('Invalid tab');

        const tab = await chrome.tabs.get(tabId);
        if (Number.isInteger(targetWindowId) && tab.windowId !== targetWindowId) {
          await chrome.tabs.move(tabId, { windowId: targetWindowId, index: -1 });
        }
        if (Number.isInteger(folderGroupId) && folderGroupId >= 0) {
          await chrome.tabs.group({ groupId: folderGroupId, tabIds: [tabId] });
        } else if (tab.groupId >= 0) {
          await chrome.tabs.ungroup([tabId]);
        }
        if (Number.isInteger(message.index) && message.index >= 0) {
          const movedTab = await chrome.tabs.get(tabId);
          await chrome.tabs.move(tabId, { windowId: movedTab.windowId, index: message.index });
        }
        await reconcileFolderMetadata().catch(() => null);
        await broadcastTabsUpdated(
          Number.isInteger(targetWindowId) ? targetWindowId : (tab.windowId ?? sender.tab?.windowId ?? null),
          { immediate: true }
        );
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_MOVE_FOLDER') {
    (async () => {
      try {
        const groupId = Number(message.groupId);
        const parentGroupId = Number(message.parentGroupId);
        if (!Number.isInteger(groupId) || groupId < 0 || groupId === parentGroupId) {
          throw new Error('Invalid folder destination');
        }
        const stored = await chrome.storage.local.get({
          [FOLDER_PARENT_KEY]: {},
          [GROUP_SPACES_KEY]: {}
        });
        const parents = stored[FOLDER_PARENT_KEY] || {};
        const groupSpaces = stored[GROUP_SPACES_KEY] || {};
        let ancestorId = parentGroupId;
        const visited = new Set([groupId]);
        while (ancestorId >= 0) {
          if (visited.has(ancestorId)) throw new Error('Folders cannot be nested inside themselves');
          visited.add(ancestorId);
          ancestorId = Number(parents[String(ancestorId)] ?? -1);
        }
        if (parentGroupId < 0) {
          delete parents[String(groupId)];
        } else {
          parents[String(groupId)] = parentGroupId;
          if (groupSpaces[String(parentGroupId)]) {
            groupSpaces[String(groupId)] = groupSpaces[String(parentGroupId)];
          }
        }
        await chrome.storage.local.set({
          [FOLDER_PARENT_KEY]: parents,
          [GROUP_SPACES_KEY]: groupSpaces
        });
        await reconcileFolderMetadata().catch(() => null);
        await broadcastTabsUpdated(sender.tab?.windowId ?? null, { immediate: true });
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_NAVIGATE') {
    (async () => {
      try {
        const { url, newTab } = message;
        if (!url) {
          sendResponse({ ok: false });
          return;
        }
        // If caller opens a New Tab (+ New Tab / ⌘T / ⌘K)
        if (newTab) {
          const createOptions = { url, active: true };
          if (sender.tab?.windowId) {
            createOptions.windowId = sender.tab.windowId;
          }
          if (sender.tab?.id) {
            // Keep this tab associated with its source so frameless-window
            // handoff can adopt it into the same Chrome window if needed.
            createOptions.openerTabId = sender.tab.id;
          }
          await chrome.tabs.create(createOptions);
        } else if (sender.tab?.id) {
          await chrome.tabs.update(sender.tab.id, { url });
        } else {
          const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (activeTab?.id) {
            await chrome.tabs.update(activeTab.id, { url });
          } else {
            await chrome.tabs.create({ url });
          }
        }
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_TOGGLE_FULLSCREEN') {
    (async () => {
      try {
        const windowId = sender.tab?.windowId;
        const win = windowId
          ? await chrome.windows.get(windowId)
          : await chrome.windows.getCurrent();
        const nextState = win.state === 'fullscreen' ? 'normal' : 'fullscreen';
        await chrome.windows.update(win.id, { state: nextState });
        sendResponse({ ok: true, state: nextState });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_TOGGLE_FRAMELESS_WINDOW') {
    (async () => {
      const result = await toggleFramelessWindow(sender.tab);
      sendResponse(result);
    })();
    return true;
  }

  if (message.type === 'DIA_ENSURE_ACTIVE_TAB_INJECTED') {
    (async () => {
      try {
        const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!activeTab || !activeTab.id) {
          sendResponse({ ok: false, restricted: true });
          return;
        }
        if (!isInjectableUrl(activeTab.url)) {
          sendResponse({ ok: false, restricted: true, url: activeTab.url });
          return;
        }
        const ok = await ensureTabInjected(activeTab.id, activeTab.url);
        sendResponse({ ok, restricted: !ok, url: activeTab.url });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_LIST_DOWNLOADS') {
    (async () => {
      try {
        const { enabled = false } = await chrome.storage.sync.get({ enabled: false });
        if (!enabled || !await isArcflowActive()) { sendResponse({ ok: false, items: [] }); return; }
        const query = String(message.query || '').trim().slice(0, 200);
        const items = await chrome.downloads.search({ limit: 200, orderBy: ['-startTime'], ...(query ? { query: query.split(/\s+/) } : {}) });
        sendResponse({ ok: true, items: items.map(({ id, filename, state, danger, exists, startTime, bytesReceived, totalBytes, paused, error }) => ({ id, filename, state, danger, exists, startTime, bytesReceived, totalBytes, paused, error })) });
      } catch (err) { sendResponse({ ok: false, error: String(err) }); }
    })();
    return true;
  }

  if (message.type === 'DIA_DOWNLOAD_ACTION') {
    (async () => {
      try {
        const id = Number(message.id);
        if (!Number.isInteger(id) || id < 0 || !['open', 'show'].includes(message.action)) throw new Error('Invalid download action');
        // Call open immediately so Chrome can associate it with the user's click.
        // Chrome itself enforces completion and download safety for open().
        if (message.action === 'open') await chrome.downloads.open(id);
        else {
          const [item] = await chrome.downloads.search({ id });
          if (!item || item.state !== 'complete' || item.exists === false || !['safe', 'accepted'].includes(item.danger)) throw new Error('This file is not available.');
          await chrome.downloads.show(id);
        }
        sendResponse({ ok: true });
      } catch (err) { sendResponse({ ok: false, error: String(err) }); }
    })();
    return true;
  }

  if (message.type === 'DIA_OPEN_DOWNLOADS') {
    (async () => {
      try {
        const downloadsUrl = 'chrome://downloads/';
        if (sender.tab?.windowId) {
          await chrome.tabs.create({ windowId: sender.tab.windowId, url: downloadsUrl, active: true });
          sendResponse({ ok: true });
          return;
        }
        const currentWin = await chrome.windows.getCurrent();
        if (currentWin && currentWin.type === 'normal') {
          await chrome.tabs.create({ windowId: currentWin.id, url: downloadsUrl, active: true });
        } else {
          await chrome.tabs.create({ url: downloadsUrl, active: true });
        }
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_OPEN_SHORTCUTS_SETTINGS') {
    (async () => {
      try {
        const targetUrl = 'chrome://extensions/shortcuts';
        if (sender.tab?.windowId) {
          await chrome.tabs.create({ windowId: sender.tab.windowId, url: targetUrl, active: true });
          sendResponse({ ok: true });
          return;
        }
        await chrome.tabs.create({ url: targetUrl, active: true });
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_GET_INSTALLED_EXTENSIONS') {
    (async () => {
      try {
        const { enabled = false } = await chrome.storage.sync.get({ enabled: false });
        if (!enabled || !await isArcflowActive()) { sendResponse({ ok: true, extensions: [] }); return; }
        const extensions = await getInstalledExtensionsList();
        sendResponse({ ok: true, extensions });
      } catch (err) {
        sendResponse({ ok: false, extensions: [], error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_OPEN_EXTENSION') {
    (async () => {
      if (!message.isSelf) {
        sendResponse({
          ok: false,
          unsupported: true,
          message: 'Use the extension’s native Chrome toolbar icon to open its popup.'
        });
        return;
      }

      try {
        if (typeof chrome.action?.openPopup !== 'function') {
          throw new Error('Chrome action popup API is unavailable');
        }
        const options = sender.tab?.windowId ? { windowId: sender.tab.windowId } : undefined;
        await chrome.action.openPopup(options);
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({
          ok: false,
          unsupported: true,
          error: String(err),
          message: 'Open Arcflow from its native Chrome toolbar icon.'
        });
      }
    })();
    return true;
  }

  // ---- v1.1.0 Arc Sidebar Actions ----

  if (message.type === 'DIA_DUPLICATE_TAB') {
    (async () => {
      try {
        const targetId = message.tabId || sender.tab?.id;
        if (!targetId) throw new Error('Missing tabId');
        const duplicated = await chrome.tabs.duplicate(targetId);
        await broadcastTabsUpdated();
        sendResponse({ ok: true, tabId: duplicated?.id ?? null });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_TOGGLE_MUTE_TAB') {
    (async () => {
      try {
        const targetId = message.tabId || sender.tab?.id;
        if (!targetId) throw new Error('Missing tabId');
        const tab = await chrome.tabs.get(targetId);
        const nextMuted = typeof message.muted === 'boolean' ? message.muted : !tab.mutedInfo?.muted;
        await chrome.tabs.update(targetId, { muted: nextMuted });
        await broadcastTabsUpdated();
        sendResponse({ ok: true, muted: nextMuted });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_RENAME_TAB') {
    (async () => {
      try {
        const targetId = Number(message.tabId);
        if (!Number.isInteger(targetId)) throw new Error('Invalid tabId');
        const title = String(message.title || '').trim().slice(0, 120);
        const stored = await chrome.storage.local.get({ [CUSTOM_TITLES_KEY]: {} });
        const map = stored[CUSTOM_TITLES_KEY] || {};
        if (title) map[String(targetId)] = title;
        else delete map[String(targetId)];
        await chrome.storage.local.set({ [CUSTOM_TITLES_KEY]: map });
        await broadcastTabsUpdated();
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_RESET_PINNED_TAB') {
    (async () => {
      try {
        const targetId = Number(message.tabId);
        if (!Number.isInteger(targetId)) throw new Error('Invalid tabId');
        const tab = await chrome.tabs.get(targetId);
        const stored = await chrome.storage.local.get({ [PINNED_ORIGINS_KEY]: {} });
        const originUrl = stored[PINNED_ORIGINS_KEY]?.[String(targetId)];
        if (!originUrl || originUrl === tab.url) {
          sendResponse({ ok: true, reset: false });
          return;
        }
        if (message.keepCurrentInNewTab && tab.url && isInjectableUrl(tab.url)) {
          await chrome.tabs.create({ windowId: tab.windowId, url: tab.url, active: false });
        }
        await chrome.tabs.update(targetId, { url: originUrl, active: true });
        await broadcastTabsUpdated();
        sendResponse({ ok: true, reset: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_EDIT_PINNED_URL') {
    (async () => {
      try {
        const targetId = Number(message.tabId);
        const rawUrl = String(message.url || '').trim();
        if (!Number.isInteger(targetId) || !isInjectableUrl(rawUrl)) throw new Error('Invalid pinned URL');
        const stored = await chrome.storage.local.get({ [PINNED_ORIGINS_KEY]: {} });
        const origins = stored[PINNED_ORIGINS_KEY] || {};
        origins[String(targetId)] = rawUrl;
        await chrome.storage.local.set({ [PINNED_ORIGINS_KEY]: origins });
        if (message.navigate !== false) {
          await chrome.tabs.update(targetId, { url: rawUrl });
        }
        await broadcastTabsUpdated();
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_CREATE_FOLDER') {
    (async () => {
      try {
        const tabIds = (Array.isArray(message.tabIds) ? message.tabIds : [])
          .map(Number)
          .filter((id) => Number.isInteger(id));
        if (!tabIds.length) throw new Error('No tabs selected');
        const title = String(message.title || 'New Folder').trim().slice(0, 80) || 'New Folder';
        const color = TAB_GROUP_COLORS.includes(message.color)
          ? message.color
          : TAB_GROUP_COLORS[Math.floor(Math.random() * TAB_GROUP_COLORS.length)];
        const groupId = await chrome.tabs.group({ tabIds });
        if (chrome.tabGroups?.update) {
          await chrome.tabGroups.update(groupId, { title, color });
        }
        const { activeSpaceId } = await getSpacesState();
        const stored = await chrome.storage.local.get({ [GROUP_SPACES_KEY]: {} });
        const groupSpaces = stored[GROUP_SPACES_KEY] || {};
        groupSpaces[String(groupId)] = message.spaceId || activeSpaceId;
        await chrome.storage.local.set({ [GROUP_SPACES_KEY]: groupSpaces });
        await reconcileFolderMetadata().catch(() => null);
        await broadcastTabsUpdated(sender.tab?.windowId ?? null, { immediate: true });
        sendResponse({ ok: true, groupId });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_DUPLICATE_FOLDER') {
    (async () => {
      try {
        const groupId = Number(message.groupId);
        if (!Number.isInteger(groupId) || groupId < 0) throw new Error('Invalid folder');
        const group = await chrome.tabGroups.get(groupId);
        const tabs = await chrome.tabs.query({ groupId });
        if (!tabs.length) throw new Error('Empty folder');
        const createdIds = [];
        for (const t of tabs) {
          if (!t.url) continue;
          const created = await chrome.tabs.create({ windowId: t.windowId, url: t.url, active: false });
          if (created?.id) createdIds.push(created.id);
        }
        if (!createdIds.length) throw new Error('Could not duplicate tabs');
        const newGroupId = await chrome.tabs.group({ tabIds: createdIds });
        await chrome.tabGroups.update(newGroupId, {
          title: `${group.title || 'Folder'} Copy`,
          color: group.color || 'blue'
        });
        const stored = await chrome.storage.local.get({ [GROUP_SPACES_KEY]: {} });
        const groupSpaces = stored[GROUP_SPACES_KEY] || {};
        if (groupSpaces[String(groupId)]) {
          groupSpaces[String(newGroupId)] = groupSpaces[String(groupId)];
          await chrome.storage.local.set({ [GROUP_SPACES_KEY]: groupSpaces });
        }
        await reconcileFolderMetadata().catch(() => null);
        await broadcastTabsUpdated(sender.tab?.windowId ?? null, { immediate: true });
        sendResponse({ ok: true, groupId: newGroupId });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_SET_FOLDER_ICON') {
    (async () => {
      try {
        const groupId = Number(message.groupId);
        if (!Number.isInteger(groupId) || groupId < 0) throw new Error('Invalid folder');
        const icon = String(message.icon || '').trim().slice(0, 8);
        const stored = await chrome.storage.local.get({ [FOLDER_ICONS_KEY]: {} });
        const icons = stored[FOLDER_ICONS_KEY] || {};
        if (icon) icons[String(groupId)] = icon;
        else delete icons[String(groupId)];
        await chrome.storage.local.set({ [FOLDER_ICONS_KEY]: icons });
        await reconcileFolderMetadata().catch(() => null);
        await broadcastTabsUpdated(sender.tab?.windowId ?? null, { immediate: true });
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_PASTE_URL_INTO_FOLDER') {
    (async () => {
      try {
        const groupId = Number(message.groupId);
        const url = String(message.url || '').trim();
        if (!Number.isInteger(groupId) || groupId < 0 || !isInjectableUrl(url)) {
          throw new Error('Invalid URL or folder');
        }
        const group = await chrome.tabGroups.get(groupId);
        const created = await chrome.tabs.create({ windowId: group.windowId, url, active: true });
        if (created?.id) {
          await chrome.tabs.group({ groupId, tabIds: [created.id] });
        }
        await reconcileFolderMetadata().catch(() => null);
        await broadcastTabsUpdated(sender.tab?.windowId ?? null, { immediate: true });
        sendResponse({ ok: true, tabId: created?.id ?? null });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_DELETE_FOLDER') {
    (async () => {
      try {
        const groupId = Number(message.groupId);
        if (!Number.isInteger(groupId) || groupId < 0) throw new Error('Invalid folder');
        const tabs = await chrome.tabs.query({ groupId });
        if (message.closeTabs) {
          const ids = tabs.map((t) => t.id).filter(Boolean);
          if (ids.length) await chrome.tabs.remove(ids);
        } else {
          const ids = tabs.map((t) => t.id).filter(Boolean);
          if (ids.length) await chrome.tabs.ungroup(ids);
        }
        await reconcileFolderMetadata({ removedGroupId: groupId }).catch(() => null);
        await broadcastTabsUpdated(sender.tab?.windowId ?? null, { immediate: true });
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_CLEAR_TODAY_TABS') {
    (async () => {
      try {
        const windowId = sender.tab?.windowId || message.windowId;
        const { activeSpaceId } = await getSpacesState();
        const targetSpaceId = message.spaceId || activeSpaceId;
        const allTabs = await getEnrichedOpenTabs(Number.isInteger(windowId) ? windowId : null);
        const winTabs = windowId ? allTabs.filter((t) => t.windowId === windowId) : allTabs;
        let candidates;
        if (Array.isArray(message.tabIds) && message.tabIds.length) {
          const idSet = new Set(message.tabIds.map(Number));
          candidates = winTabs.filter((t) => idSet.has(t.id) && !t.pinned);
        } else {
          candidates = winTabs.filter(
            (t) => !t.pinned && (t.groupId ?? -1) < 0 && !t.audible && t.spaceId === targetSpaceId
          );
        }
        // Keep at least one tab open in the window
        if (candidates.length >= winTabs.length && winTabs.length > 0) {
          const activeId = sender.tab?.id;
          candidates = candidates.filter((t) => t.id !== activeId);
          if (candidates.length >= winTabs.length) candidates = candidates.slice(0, winTabs.length - 1);
        }
        if (!candidates.length) {
          sendResponse({ ok: true, count: 0, archived: [] });
          return;
        }
        const archivedEntries = candidates
          .filter((t) => isInjectableUrl(t.url))
          .map((t) => ({
            id: `arch-${Date.now()}-${t.id}-${Math.random().toString(36).slice(2, 6)}`,
            title: t.title || t.url || 'Untitled',
            url: t.url,
            favIconUrl: t.favIconUrl || '',
            spaceId: t.spaceId || targetSpaceId,
            archivedAt: Date.now(),
            reason: message.reason || 'clear'
          }));
        await appendArchivedTabs(archivedEntries);
        await chrome.tabs.remove(candidates.map((t) => t.id));
        await broadcastTabsUpdated();
        sendResponse({ ok: true, count: candidates.length, archived: archivedEntries });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_UNDO_ARCHIVE') {
    (async () => {
      try {
        const items = Array.isArray(message.items) ? message.items : [];
        if (!items.length) { sendResponse({ ok: false }); return; }
        const windowId = sender.tab?.windowId;
        const stored = await chrome.storage.local.get({ [TAB_SPACES_KEY]: {} });
        const tabSpaces = stored[TAB_SPACES_KEY] || {};
        const restoredIds = new Set(items.map((i) => i.id));
        for (const item of items) {
          if (!isInjectableUrl(item.url)) continue;
          const created = await chrome.tabs.create({ windowId, url: item.url, active: false });
          if (created?.id && item.spaceId) tabSpaces[String(created.id)] = item.spaceId;
        }
        const archive = await getArchiveList();
        await chrome.storage.local.set({
          [TAB_SPACES_KEY]: tabSpaces,
          [ARCHIVE_KEY]: archive.filter((a) => !restoredIds.has(a.id))
        });
        await broadcastTabsUpdated();
        sendResponse({ ok: true, count: items.length });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_GET_ARCHIVE') {
    (async () => {
      try {
        const query = String(message.query || '').trim().toLowerCase();
        const archive = await getArchiveList();
        const items = query
          ? archive.filter((a) => (a.title || '').toLowerCase().includes(query) || (a.url || '').toLowerCase().includes(query))
          : archive;
        sendResponse({ ok: true, items: items.slice(0, 200) });
      } catch (err) {
        sendResponse({ ok: false, items: [], error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_RESTORE_ARCHIVE_ITEM') {
    (async () => {
      try {
        const archive = await getArchiveList();
        const item = archive.find((a) => a.id === message.id);
        if (!item || !isInjectableUrl(item.url)) throw new Error('Archived item unavailable');
        const created = await chrome.tabs.create({
          windowId: sender.tab?.windowId,
          url: item.url,
          active: true
        });
        const stored = await chrome.storage.local.get({ [TAB_SPACES_KEY]: {} });
        const tabSpaces = stored[TAB_SPACES_KEY] || {};
        if (created?.id && item.spaceId) tabSpaces[String(created.id)] = item.spaceId;
        await chrome.storage.local.set({
          [TAB_SPACES_KEY]: tabSpaces,
          [ARCHIVE_KEY]: archive.filter((a) => a.id !== item.id)
        });
        await broadcastTabsUpdated();
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_CLEAR_ARCHIVE') {
    (async () => {
      try {
        await chrome.storage.local.set({ [ARCHIVE_KEY]: [] });
        await broadcastTabsUpdated();
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_MANAGE_FAVORITES') {
    (async () => {
      try {
        const favorites = await getFavoritesList();
        const action = message.action;
        if (action === 'add') {
          const url = String(message.url || '').trim();
          if (!isInjectableUrl(url)) throw new Error('Only http(s) pages can be favorited');
          if (favorites.some((f) => f.url === url)) {
            sendResponse({ ok: true, favorites, existed: true });
            return;
          }
          if (favorites.length >= 12) throw new Error('Maximum of 12 Favorites reached');
          favorites.push({
            id: `fav-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            url,
            title: String(message.title || url).slice(0, 120),
            favIconUrl: String(message.favIconUrl || ''),
            customIcon: ''
          });
          await chrome.storage.local.set({ [FAVORITES_KEY]: favorites });
          await broadcastTabsUpdated();
          sendResponse({ ok: true, favorites });
          return;
        }
        if (action === 'remove') {
          const next = favorites.filter((f) => f.id !== message.id && f.url !== message.url);
          await chrome.storage.local.set({ [FAVORITES_KEY]: next });
          await broadcastTabsUpdated();
          sendResponse({ ok: true, favorites: next });
          return;
        }
        if (action === 'setIcon') {
          const target = favorites.find((f) => f.id === message.id);
          if (target) {
            target.customIcon = String(message.icon || '').trim().slice(0, 8);
            await chrome.storage.local.set({ [FAVORITES_KEY]: favorites });
            await broadcastTabsUpdated();
          }
          sendResponse({ ok: true, favorites });
          return;
        }
        if (action === 'open') {
          const target = favorites.find((f) => f.id === message.id);
          if (!target) throw new Error('Favorite not found');
          const allTabs = await chrome.tabs.query({ windowId: sender.tab?.windowId });
          const existing = allTabs.find((t) => t.url === target.url || (t.url && t.url.startsWith(target.url.replace(/\/$/, ''))));
          if (existing?.id) {
            await chrome.tabs.update(existing.id, { active: true });
          } else {
            await chrome.tabs.create({ windowId: sender.tab?.windowId, url: target.url, active: true });
          }
          sendResponse({ ok: true });
          return;
        }
        throw new Error('Unknown favorites action');
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_MANAGE_SPACES') {
    (async () => {
      try {
        const { spaces, activeSpaceId } = await getSpacesState();
        const action = message.action;
        if (action === 'create') {
          const name = String(message.name || `Space ${spaces.length + 1}`).trim().slice(0, 40) || `Space ${spaces.length + 1}`;
          const newSpace = {
            id: `space-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            name,
            icon: String(message.icon || SPACE_SHAPES[spaces.length % SPACE_SHAPES.length]).slice(0, 12),
            themePreset: message.themePreset || 'arc-lavender',
            frameColor: message.frameColor || '#ebecf7',
            uiTheme: message.uiTheme || 'light',
            lastActiveTabId: null
          };
          const activeIdx = spaces.findIndex((s) => s.id === activeSpaceId);
          spaces.splice(activeIdx >= 0 ? activeIdx + 1 : spaces.length, 0, newSpace);
          await chrome.storage.local.set({ [SPACES_KEY]: spaces, [ACTIVE_SPACE_KEY]: newSpace.id });
          await chrome.storage.sync.set({
            framePreset: newSpace.themePreset,
            frameColor: newSpace.frameColor,
            uiTheme: newSpace.uiTheme,
            userChangedTheme: true
          });
          await broadcastTabsUpdated();
          sendResponse({ ok: true, spaces, activeSpaceId: newSpace.id, space: newSpace });
          return;
        }
        if (action === 'switch') {
          const target = spaces.find((s) => s.id === message.spaceId);
          if (!target) throw new Error('Space not found');
          await chrome.storage.local.set({ [ACTIVE_SPACE_KEY]: target.id });
          await chrome.storage.sync.set({
            framePreset: target.themePreset || 'arc-lavender',
            frameColor: target.frameColor || '#ebecf7',
            uiTheme: target.uiTheme || 'light',
            userChangedTheme: true
          });
          if (target.lastActiveTabId) {
            const tab = await chrome.tabs.get(target.lastActiveTabId).catch(() => null);
            if (tab?.id) await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
          }
          await broadcastTabsUpdated();
          sendResponse({ ok: true, spaces, activeSpaceId: target.id });
          return;
        }
        if (action === 'rename') {
          const target = spaces.find((s) => s.id === (message.spaceId || activeSpaceId));
          const name = String(message.name || '').trim().slice(0, 40);
          if (target && name) {
            target.name = name;
            await chrome.storage.local.set({ [SPACES_KEY]: spaces });
            await broadcastTabsUpdated();
          }
          sendResponse({ ok: true, spaces, activeSpaceId });
          return;
        }
        if (action === 'setIcon') {
          const target = spaces.find((s) => s.id === (message.spaceId || activeSpaceId));
          const icon = String(message.icon || '').trim().slice(0, 12);
          if (target && icon) {
            target.icon = icon;
            await chrome.storage.local.set({ [SPACES_KEY]: spaces });
            await broadcastTabsUpdated();
          }
          sendResponse({ ok: true, spaces, activeSpaceId });
          return;
        }
        if (action === 'setTheme') {
          const target = spaces.find((s) => s.id === (message.spaceId || activeSpaceId));
          if (target) {
            if (message.themePreset) target.themePreset = message.themePreset;
            if (message.frameColor) target.frameColor = message.frameColor;
            if (message.uiTheme) target.uiTheme = message.uiTheme;
            await chrome.storage.local.set({ [SPACES_KEY]: spaces });
            if (target.id === activeSpaceId) {
              await chrome.storage.sync.set({
                framePreset: target.themePreset,
                frameColor: target.frameColor,
                uiTheme: target.uiTheme,
                userChangedTheme: true
              });
            }
            await broadcastTabsUpdated();
          }
          sendResponse({ ok: true, spaces, activeSpaceId });
          return;
        }
        if (action === 'delete') {
          if (spaces.length <= 1) throw new Error('Cannot delete the only Space');
          const targetId = message.spaceId || activeSpaceId;
          const nextSpaces = spaces.filter((s) => s.id !== targetId);
          const fallbackId = nextSpaces[0].id;
          const stored = await chrome.storage.local.get({ [TAB_SPACES_KEY]: {}, [GROUP_SPACES_KEY]: {} });
          const tabSpaces = stored[TAB_SPACES_KEY] || {};
          const groupSpaces = stored[GROUP_SPACES_KEY] || {};
          for (const [k, v] of Object.entries(tabSpaces)) {
            if (v === targetId) tabSpaces[k] = fallbackId;
          }
          for (const [k, v] of Object.entries(groupSpaces)) {
            if (v === targetId) groupSpaces[k] = fallbackId;
          }
          const nextActive = activeSpaceId === targetId ? fallbackId : activeSpaceId;
          await chrome.storage.local.set({
            [SPACES_KEY]: nextSpaces,
            [ACTIVE_SPACE_KEY]: nextActive,
            [TAB_SPACES_KEY]: tabSpaces,
            [GROUP_SPACES_KEY]: groupSpaces
          });
          await broadcastTabsUpdated();
          sendResponse({ ok: true, spaces: nextSpaces, activeSpaceId: nextActive });
          return;
        }
        if (action === 'moveTabs') {
          const targetSpaceId = message.spaceId;
          if (!spaces.some((s) => s.id === targetSpaceId)) throw new Error('Target Space not found');
          const tabIds = (Array.isArray(message.tabIds) ? message.tabIds : []).map(Number).filter(Number.isInteger);
          const stored = await chrome.storage.local.get({ [TAB_SPACES_KEY]: {} });
          const tabSpaces = stored[TAB_SPACES_KEY] || {};
          for (const id of tabIds) tabSpaces[String(id)] = targetSpaceId;
          await chrome.storage.local.set({ [TAB_SPACES_KEY]: tabSpaces });
          await broadcastTabsUpdated();
          sendResponse({ ok: true });
          return;
        }
        throw new Error('Unknown spaces action');
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_CANCEL_DOWNLOAD') {
    (async () => {
      try {
        const id = Number(message.id);
        if (!Number.isInteger(id) || id < 0) throw new Error('Invalid download id');
        await chrome.downloads.cancel(id);
        await broadcastTabsUpdated();
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_MEDIA_CONTROL') {
    (async () => {
      try {
        const tabId = Number(message.tabId);
        const action = String(message.action || '');
        if (!Number.isInteger(tabId) || tabId <= 0 || !['playPause', 'prev', 'next'].includes(action)) {
          throw new Error('Invalid media control request');
        }
        const tab = await chrome.tabs.get(tabId);
        if (!tab || !isInjectableUrl(tab.url)) {
          sendResponse({ ok: false, error: 'Media controls are unavailable on this page.' });
          return;
        }
        const results = await chrome.scripting.executeScript({
          target: { tabId },
          args: [action],
          func: (mediaAction) => {
            const mediaEls = Array.from(document.querySelectorAll('video, audio'));
            const activeEl =
              mediaEls.find((el) => !el.paused && !el.ended && el.readyState > 0) ||
              mediaEls.find((el) => el.readyState > 0 && Number.isFinite(el.duration) && el.duration > 0) ||
              mediaEls[0] ||
              null;

            const clickFirst = (selectors) => {
              for (const sel of selectors) {
                const btn = document.querySelector(sel);
                if (btn && typeof btn.click === 'function' && !btn.disabled) {
                  btn.click();
                  return true;
                }
              }
              return false;
            };

            if (mediaAction === 'playPause') {
              if (activeEl) {
                if (activeEl.paused) {
                  const p = activeEl.play();
                  if (p && typeof p.catch === 'function') p.catch(() => {});
                  return { controlled: true, paused: false };
                }
                activeEl.pause();
                return { controlled: true, paused: true };
              }
              const clicked = clickFirst([
                '.ytp-play-button',
                '[data-testid="control-button-playpause"]',
                'button.playControl',
                'button[aria-label*="Pause" i]',
                'button[aria-label*="Play" i]'
              ]);
              return { controlled: clicked, paused: null };
            }

            if (mediaAction === 'prev') {
              const clicked = clickFirst([
                '.ytp-prev-button',
                '[data-testid="control-button-skip-back"]',
                '.skipControl__previous',
                'button[aria-label*="Previous" i]'
              ]);
              if (clicked) return { controlled: true, paused: activeEl ? activeEl.paused : null };
              if (activeEl) {
                activeEl.currentTime = activeEl.currentTime > 3 ? 0 : Math.max(0, activeEl.currentTime - 10);
                return { controlled: true, paused: activeEl.paused };
              }
              return { controlled: false, paused: null };
            }

            if (mediaAction === 'next') {
              const clicked = clickFirst([
                '.ytp-next-button',
                '[data-testid="control-button-skip-forward"]',
                '.skipControl__next',
                'button[aria-label*="Next" i]'
              ]);
              if (clicked) return { controlled: true, paused: activeEl ? activeEl.paused : null };
              if (activeEl) {
                const dur = Number.isFinite(activeEl.duration) ? activeEl.duration : activeEl.currentTime + 10;
                activeEl.currentTime = Math.min(dur, activeEl.currentTime + 10);
                return { controlled: true, paused: activeEl.paused };
              }
              return { controlled: false, paused: null };
            }

            return { controlled: false, paused: null };
          }
        });
        const outcome = results?.[0]?.result || { controlled: false, paused: null };
        await broadcastTabsUpdated(tab.windowId);
        sendResponse({ ok: true, controlled: Boolean(outcome.controlled), paused: outcome.paused });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DIA_OPEN_SITE_SETTINGS') {
    (async () => {
      try {
        const origin = String(message.origin || '').trim();
        const url = origin
          ? `chrome://settings/content/siteDetails?site=${encodeURIComponent(origin)}`
          : 'chrome://settings/content';
        await chrome.tabs.create({ windowId: sender.tab?.windowId, url, active: true });
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }

  return false;
});
