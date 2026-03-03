(function () {
  "use strict";

  // ─── GitHub API config ────────────────────────────────────────────────────
  // All vault data lives in a private GitHub repo. Each "vault" is a top-level
  // folder in that repo. Files are committed via the GitHub Contents API.
  // The user's PAT is stored in localStorage — never sent anywhere except
  // directly to api.github.com over HTTPS.

  const GH_API = "https://api.github.com";

  // ─── State ─────────────────────────────────────────────────────────────────
  const state = {
    pat: null, // GitHub Personal Access Token
    owner: null, // GitHub username
    repo: null, // repo name where vaults live
    branch: "main", // branch to read/write
    vaults: [], // top-level folder names
    currentVault: null,
    tree: [], // nested file-tree for current vault
    flatTree: [], // flat list of all blob paths (from git trees API)
    openTabs: [], // [{ vault, file, name, dirty, content, sha }]
    activeTab: null,
    previewMode: "split",
    searchQuery: "",
    collapsedFolders: new Set(),
    contextTarget: null,
  };

  // ─── DOM ───────────────────────────────────────────────────────────────────
  const $ = (id) => document.getElementById(id);

  const dom = {
    loginScreen: $("login-screen"),
    loginPat: $("login-pat"),
    loginOwner: $("login-owner"),
    loginRepo: $("login-repo"),
    loginBranch: $("login-branch"),
    loginBtn: $("login-btn"),
    loginError: $("login-error"),
    loginSpinner: $("login-spinner"),
    logoutBtn: $("logout-btn"),
    vaultSwitcher: $("vault-switcher"),
    vaultName: $("vault-name"),
    vaultDropdown: $("vault-dropdown"),
    vaultList: $("vault-list"),
    btnNewVault: $("btn-new-vault"),
    fileTree: $("file-tree"),
    fileTreeEmpty: $("file-tree-empty"),
    btnNewFile: $("btn-new-file"),
    btnNewFolder: $("btn-new-folder"),
    btnCollapseAll: $("btn-collapse-all"),
    sidebarSearch: $("sidebar-search"),
    searchClear: $("search-clear"),
    tabs: $("tabs"),
    editor: $("editor"),
    preview: $("preview"),
    panes: $("panes"),
    paneEditor: $("pane-editor"),
    panePreview: $("pane-preview"),
    paneDivider: $("pane-divider"),
    btnTogglePreview: $("btn-toggle-preview"),
    btnCopy: $("btn-copy"),
    saveIndicator: $("save-indicator"),
    saveText: $("save-text"),
    charCount: $("char-count"),
    cursorPos: $("cursor-pos"),
    statusDot: $("status-dot"),
    statusText: $("status-text"),
    noFileSplash: $("no-file-splash"),
    contextMenu: $("context-menu"),
    modalBackdrop: $("modal-backdrop"),
    modal: $("modal"),
    modalTitle: $("modal-title"),
    modalInput: $("modal-input"),
    modalHint: $("modal-hint"),
    modalConfirm: $("modal-confirm"),
    modalCancel: $("modal-cancel"),
    modalClose: $("modal-close"),
    confirmModal: $("confirm-modal"),
    confirmTitle: $("confirm-title"),
    confirmMsg: $("confirm-msg"),
    confirmOk: $("confirm-ok"),
    confirmCancel: $("confirm-cancel"),
    sidebarResize: $("sidebar-resize"),
    sidebar: $("sidebar"),
    toast: $("toast"),
  };

  // ─── Status indicator ──────────────────────────────────────────────────────
  function setStatus(kind, label) {
    dom.statusDot.className = "status-dot " + kind;
    dom.statusText.textContent = label;
  }

  // ─── GitHub API helpers ───────────────────────────────────────────────────

  function ghHeaders(extra = {}) {
    return {
      Authorization: `token ${state.pat}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...extra,
    };
  }

  async function ghFetch(method, path, body) {
    const opts = {
      method,
      headers: ghHeaders(body ? { "Content-Type": "application/json" } : {}),
      body: body ? JSON.stringify(body) : undefined,
    };
    const res = await fetch(`${GH_API}${path}`, opts);
    // 204 No Content
    if (res.status === 204) return null;
    const json = await res.json();
    if (!res.ok) {
      throw new Error(json.message || `GitHub API error ${res.status}`);
    }
    return json;
  }

  // Get a file's content + sha (returns null if 404)
  async function ghGetFile(repoPath) {
    try {
      const data = await ghFetch(
        "GET",
        `/repos/${state.owner}/${state.repo}/contents/${encodeFilePath(repoPath)}?ref=${encodeURIComponent(state.branch)}`,
      );
      const content =
        data.encoding === "base64"
          ? decodeBase64Utf8(data.content)
          : data.content;
      return { content, sha: data.sha };
    } catch (err) {
      if (err.message && err.message.includes("Not Found")) return null;
      throw err;
    }
  }

  // Create or update a file (sha required for updates)
  async function ghPutFile(repoPath, content, sha, message) {
    const body = {
      message: message || `update ${repoPath}`,
      content: encodeBase64Utf8(content),
      branch: state.branch,
    };
    if (sha) body.sha = sha;
    return ghFetch(
      "PUT",
      `/repos/${state.owner}/${state.repo}/contents/${encodeFilePath(repoPath)}`,
      body,
    );
  }

  // Delete a file
  async function ghDeleteFile(repoPath, sha, message) {
    return ghFetch(
      "DELETE",
      `/repos/${state.owner}/${state.repo}/contents/${encodeFilePath(repoPath)}`,
      {
        message: message || `delete ${repoPath}`,
        sha,
        branch: state.branch,
      },
    );
  }

  // Get the full recursive git tree for the repo
  async function ghGetTree() {
    // First get branch info to find tree sha
    const branchData = await ghFetch(
      "GET",
      `/repos/${state.owner}/${state.repo}/branches/${encodeURIComponent(state.branch)}`,
    );
    const treeSha = branchData.commit.commit.tree.sha;
    const treeData = await ghFetch(
      "GET",
      `/repos/${state.owner}/${state.repo}/git/trees/${treeSha}?recursive=1`,
    );
    return treeData.tree; // array of { path, type, sha, ... }
  }

  // Encode a repo file path for URL (each segment separately)
  function encodeFilePath(p) {
    return p.split("/").map(encodeURIComponent).join("/");
  }

  // ─── Base64 / UTF-8 helpers ───────────────────────────────────────────────
  // GitHub returns base64 with line breaks; we need to handle UTF-8 properly.

  function encodeBase64Utf8(str) {
    // TextEncoder -> Uint8Array -> base64
    const bytes = new TextEncoder().encode(str);
    let binary = "";
    bytes.forEach((b) => (binary += String.fromCharCode(b)));
    return btoa(binary);
  }

  function decodeBase64Utf8(b64) {
    const clean = b64.replace(/\s/g, "");
    const binary = atob(clean);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  }

  // ─── Auth / Login ─────────────────────────────────────────────────────────

  function loadCredentials() {
    const pat = localStorage.getItem("pyroclasm:pat");
    const owner = localStorage.getItem("pyroclasm:owner");
    const repo = localStorage.getItem("pyroclasm:repo");
    const branch = localStorage.getItem("pyroclasm:branch") || "main";
    return { pat, owner, repo, branch };
  }

  function saveCredentials() {
    localStorage.setItem("pyroclasm:pat", state.pat);
    localStorage.setItem("pyroclasm:owner", state.owner);
    localStorage.setItem("pyroclasm:repo", state.repo);
    localStorage.setItem("pyroclasm:branch", state.branch);
  }

  function clearCredentials() {
    localStorage.removeItem("pyroclasm:pat");
    localStorage.removeItem("pyroclasm:owner");
    localStorage.removeItem("pyroclasm:repo");
    localStorage.removeItem("pyroclasm:branch");
    localStorage.removeItem("pyroclasm:vault");
  }

  function showLoginScreen(errorMsg) {
    const creds = loadCredentials();
    if (creds.owner) dom.loginOwner.value = creds.owner;
    if (creds.repo) dom.loginRepo.value = creds.repo;
    if (creds.branch && creds.branch !== "main")
      dom.loginBranch.value = creds.branch;

    dom.loginError.textContent = errorMsg || "";
    dom.loginError.hidden = !errorMsg;
    dom.loginScreen.hidden = false;
    dom.loginSpinner.hidden = true;
    dom.loginBtn.disabled = false;
    setTimeout(() => dom.loginPat.focus(), 50);
  }

  function hideLoginScreen() {
    dom.loginScreen.hidden = true;
  }

  async function attemptLogin() {
    const pat = dom.loginPat.value.trim();
    const owner = dom.loginOwner.value.trim();
    const repo = dom.loginRepo.value.trim();
    const branch = dom.loginBranch.value.trim() || "main";

    if (!pat || !owner || !repo) {
      dom.loginError.textContent = "All fields are required.";
      dom.loginError.hidden = false;
      return;
    }

    dom.loginError.hidden = true;
    dom.loginSpinner.hidden = false;
    dom.loginBtn.disabled = true;
    setStatus("", "Connecting…");

    try {
      // Validate: try to read the repo
      state.pat = pat;
      state.owner = owner;
      state.repo = repo;
      state.branch = branch;

      await ghFetch("GET", `/repos/${owner}/${repo}`);

      // Success
      saveCredentials();
      hideLoginScreen();
      setStatus("connected", "Connected");
      await loadVaults();
    } catch (err) {
      state.pat = null;
      setStatus("disconnected", "Disconnected");
      dom.loginSpinner.hidden = true;
      dom.loginBtn.disabled = false;
      dom.loginError.textContent = err.message.includes("Not Found")
        ? "Repo not found. Check owner, repo name, and that your PAT has repo access."
        : err.message.includes("Bad credentials")
          ? "Invalid PAT. Make sure it has not expired and has repo scope."
          : `Login failed: ${err.message}`;
      dom.loginError.hidden = false;
    }
  }

  dom.loginBtn.addEventListener("click", attemptLogin);
  dom.loginPat.addEventListener("keydown", (e) => {
    if (e.key === "Enter") attemptLogin();
  });
  dom.loginOwner.addEventListener("keydown", (e) => {
    if (e.key === "Enter") attemptLogin();
  });
  dom.loginRepo.addEventListener("keydown", (e) => {
    if (e.key === "Enter") attemptLogin();
  });
  dom.loginBranch.addEventListener("keydown", (e) => {
    if (e.key === "Enter") attemptLogin();
  });

  dom.logoutBtn.addEventListener("click", () => {
    clearCredentials();
    state.pat = null;
    state.owner = null;
    state.repo = null;
    state.vaults = [];
    state.currentVault = null;
    state.tree = [];
    state.openTabs = [];
    state.activeTab = null;
    dom.vaultName.textContent = "No vault";
    dom.fileTree.innerHTML = "";
    dom.fileTree.appendChild(dom.fileTreeEmpty);
    dom.fileTreeEmpty.style.display = "flex";
    dom.tabs.innerHTML = "";
    dom.editor.value = "";
    dom.preview.innerHTML =
      '<p class="preview-placeholder">Preview will appear here.</p>';
    showSplash();
    setStatus("disconnected", "Signed out");
    showLoginScreen();
  });

  // ─── Vault management ─────────────────────────────────────────────────────
  // "Vaults" = top-level directories in the repo.
  // We discover them from the git tree.

  async function loadVaults() {
    try {
      setStatus("", "Loading…");
      const tree = await ghGetTree();
      state.flatTree = tree;

      // Top-level directories = vaults
      const topDirs = new Set();
      tree.forEach((item) => {
        if (item.type === "tree") {
          const parts = item.path.split("/");
          if (parts.length === 1) topDirs.add(item.path);
        }
        if (item.type === "blob") {
          const parts = item.path.split("/");
          if (parts.length >= 2) topDirs.add(parts[0]);
        }
      });

      state.vaults = [...topDirs].sort();
      setStatus("connected", "Connected");

      if (state.vaults.length === 0) {
        // Seed a default vault with a welcome note
        await createVaultWithSeed("My Vault");
        await loadVaults();
        return;
      }

      renderVaultList();

      const last = localStorage.getItem("pyroclasm:vault");
      if (last && state.vaults.includes(last)) {
        await switchVault(last);
      } else {
        await switchVault(state.vaults[0]);
      }
    } catch (err) {
      setStatus("disconnected", "Error");
      showToast("Failed to load vaults: " + err.message);
    }
  }

  async function createVaultWithSeed(vaultName) {
    const welcomePath = `${vaultName}/Welcome.md`;
    const welcomeContent = `# Welcome to Pyroclasm 🔥\n\nThis is your first note.\n\nStart writing in **Markdown** and the preview updates in real time.\n\n## Features\n\n- 📁 Multiple vaults\n- 🗂️ File tree sidebar\n- ✏️ Real-time preview\n- 💾 Auto-save to GitHub\n`;
    await ghPutFile(
      welcomePath,
      welcomeContent,
      null,
      `init: create default vault`,
    );
  }

  function renderVaultList() {
    dom.vaultList.innerHTML = "";
    state.vaults.forEach((v) => {
      const row = document.createElement("div");
      row.className = "dropdown-vault-row";

      const item = document.createElement("button");
      item.className =
        "dropdown-item" + (v === state.currentVault ? " selected" : "");
      item.textContent = v;
      item.title = v;
      item.addEventListener("click", async () => {
        closeDropdown();
        await switchVault(v);
      });

      const actions = document.createElement("div");
      actions.className = "dropdown-vault-actions";

      const renameBtn = makeIconBtn(icons.pencil, "Rename vault", async () => {
        closeDropdown();
        promptModal({
          title: "Rename vault",
          placeholder: v,
          initial: v,
          confirm: "Rename",
          hint: "Enter a new name for this vault.",
          validate: (name) => {
            if (!name.trim()) return "Name cannot be empty.";
            if (state.vaults.includes(name.trim()) && name.trim() !== v)
              return "A vault with that name already exists.";
          },
          onConfirm: async (name) => {
            try {
              await renameVault(v, name.trim());
              const wasActive = state.currentVault === v;
              await refreshFlatTree();
              rebuildVaultList();
              if (wasActive) await switchVault(name.trim());
              showToast(`Vault renamed to "${name.trim()}"`);
            } catch (err) {
              showToast(err.message);
            }
          },
        });
      });
      renameBtn.classList.add("dropdown-vault-act-btn");

      const deleteBtn = makeIconBtn(icons.trash, "Delete vault", () => {
        closeDropdown();
        confirmModal({
          title: "Delete vault",
          message: `Permanently delete vault "${v}" and all its notes?`,
          confirmLabel: "Delete",
          onConfirm: async () => {
            try {
              await deleteVaultFiles(v);
              if (state.currentVault === v) {
                state.currentVault = null;
                state.tree = [];
                state.openTabs = [];
                state.activeTab = null;
                renderFileTree();
                renderTabs();
                showSplash();
              }
              await refreshFlatTree();
              rebuildVaultList();
              showToast(`Vault "${v}" deleted.`);
            } catch (err) {
              showToast(err.message);
            }
          },
        });
      });
      deleteBtn.classList.add("dropdown-vault-act-btn", "danger");

      actions.appendChild(renameBtn);
      actions.appendChild(deleteBtn);
      row.appendChild(item);
      row.appendChild(actions);
      dom.vaultList.appendChild(row);
    });
  }

  // Rename vault = move all files from old prefix to new prefix
  async function renameVault(oldName, newName) {
    const files = state.flatTree.filter(
      (item) =>
        item.type === "blob" &&
        (item.path === `${oldName}` || item.path.startsWith(`${oldName}/`)),
    );
    for (const f of files) {
      const data = await ghGetFile(f.path);
      if (!data) continue;
      const newPath = newName + f.path.slice(oldName.length);
      await ghPutFile(
        newPath,
        data.content,
        null,
        `rename vault: ${f.path} -> ${newPath}`,
      );
      await ghDeleteFile(f.path, f.sha, `rename vault cleanup: ${f.path}`);
    }
    // Update open tabs
    state.openTabs.forEach((t) => {
      if (t.vault === oldName) {
        t.vault = newName;
        t.file = newName + t.file.slice(oldName.length);
        if (state.activeTab === oldName + t.file.slice(newName.length))
          state.activeTab = t.file;
      }
    });
  }

  // Delete all files in a vault
  async function deleteVaultFiles(vaultName) {
    const files = state.flatTree.filter(
      (item) => item.type === "blob" && item.path.startsWith(`${vaultName}/`),
    );
    for (const f of files) {
      await ghDeleteFile(f.path, f.sha, `delete vault: ${f.path}`);
    }
  }

  // Rebuild the vaults list from flat tree without full reload
  function rebuildVaultList() {
    const topDirs = new Set();
    state.flatTree.forEach((item) => {
      if (item.type === "blob") {
        const parts = item.path.split("/");
        if (parts.length >= 2) topDirs.add(parts[0]);
      }
    });
    state.vaults = [...topDirs].sort();
    renderVaultList();
    dom.vaultName.textContent = state.currentVault || "No vault";
  }

  async function switchVault(name) {
    state.currentVault = name;
    dom.vaultName.textContent = name;
    localStorage.setItem("pyroclasm:vault", name);
    renderVaultList();
    await refreshTree();

    state.openTabs = state.openTabs.filter((t) => t.vault === name);
    if (!state.openTabs.find((t) => t.file === state.activeTab)) {
      state.activeTab = state.openTabs.length
        ? state.openTabs[state.openTabs.length - 1].file
        : null;
    }
    renderTabs();
    if (state.activeTab) {
      loadTabContent(state.activeTab);
    } else {
      showSplash();
    }
  }

  // ─── File tree ────────────────────────────────────────────────────────────

  async function refreshFlatTree() {
    state.flatTree = await ghGetTree();
  }

  async function refreshTree() {
    if (!state.currentVault) return;
    try {
      setStatus("", "Loading…");
      await refreshFlatTree();
      state.tree = buildNestedTree(
        state.flatTree.filter(
          (item) =>
            item.type === "blob" &&
            item.path.startsWith(`${state.currentVault}/`) &&
            item.path.endsWith(".md"),
        ),
        state.currentVault,
      );
      setStatus("connected", "Connected");
      renderFileTree();
    } catch (err) {
      setStatus("disconnected", "Error");
      showToast("Failed to load file tree.");
    }
  }

  // Convert flat blob list into nested tree structure
  function buildNestedTree(blobs, vaultPrefix) {
    const root = [];

    blobs.forEach((blob) => {
      // Strip the vault prefix
      const rel = blob.path.slice(vaultPrefix.length + 1); // e.g. "folder/note.md"
      const parts = rel.split("/");
      let current = root;

      for (let i = 0; i < parts.length - 1; i++) {
        const folderName = parts[i];
        const folderPath = parts.slice(0, i + 1).join("/");
        let folder = current.find(
          (n) => n.type === "folder" && n.name === folderName,
        );
        if (!folder) {
          folder = {
            type: "folder",
            name: folderName,
            path: folderPath,
            children: [],
          };
          current.push(folder);
        }
        current = folder.children;
      }

      const fileName = parts[parts.length - 1];
      current.push({
        type: "file",
        name: fileName,
        path: rel,
        sha: blob.sha,
      });
    });

    // Sort: folders first, then files, both alphabetical
    function sortNodes(nodes) {
      nodes.sort((a, b) => {
        if (a.type !== b.type) return a.type === "folder" ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      nodes.forEach((n) => {
        if (n.type === "folder") sortNodes(n.children);
      });
    }
    sortNodes(root);
    return root;
  }

  function renderFileTree() {
    const container = dom.fileTree;
    [...container.children].forEach((c) => {
      if (c !== dom.fileTreeEmpty) c.remove();
    });

    const q = state.searchQuery.toLowerCase().trim();
    const nodes = q ? filterTree(state.tree, q) : state.tree;

    if (!nodes.length) {
      dom.fileTreeEmpty.style.display = "flex";
      return;
    }
    dom.fileTreeEmpty.style.display = "none";
    nodes.forEach((node) => container.appendChild(buildTreeNode(node, 0, q)));
  }

  function filterTree(nodes, q) {
    const result = [];
    for (const node of nodes) {
      if (node.type === "file") {
        if (node.name.toLowerCase().includes(q)) result.push(node);
      } else {
        const filteredChildren = filterTree(node.children, q);
        if (filteredChildren.length)
          result.push({ ...node, children: filteredChildren });
      }
    }
    return result;
  }

  function buildTreeNode(node, depth, q = "") {
    const wrapper = document.createElement("div");
    wrapper.className = "tree-node";

    const row = document.createElement("div");
    row.className = "tree-row";
    if (node.type === "file" && node.path === state.activeTab)
      row.classList.add("active");
    row.dataset.path = node.path;
    row.dataset.type = node.type;

    const indent = document.createElement("div");
    indent.className = "tree-indent";
    indent.style.paddingLeft = `${depth * 16 + 8}px`;
    row.appendChild(indent);

    if (node.type === "folder") {
      const toggle = document.createElement("span");
      toggle.className =
        "tree-toggle" + (state.collapsedFolders.has(node.path) ? "" : " open");
      toggle.innerHTML = icons.chevronRight;
      row.appendChild(toggle);

      const icon = document.createElement("span");
      icon.className = "tree-icon folder-icon";
      icon.innerHTML = icons.folder;
      row.appendChild(icon);
    } else {
      const spacer = document.createElement("span");
      spacer.style.width = "16px";
      spacer.style.flexShrink = "0";
      row.appendChild(spacer);

      const icon = document.createElement("span");
      icon.className = "tree-icon file-icon";
      icon.innerHTML = icons.file;
      row.appendChild(icon);
    }

    const label = document.createElement("span");
    label.className = "tree-label";
    const displayName =
      node.type === "file" ? node.name.replace(/\.md$/, "") : node.name;

    if (q) {
      label.innerHTML = highlightMatch(displayName, q);
    } else {
      label.textContent = displayName;
    }
    row.appendChild(label);

    row.addEventListener("click", async (e) => {
      if (e.target.closest(".tree-toggle")) {
        toggleFolder(node.path);
        return;
      }
      if (node.type === "file") {
        await openFile(node.path);
      } else {
        toggleFolder(node.path);
      }
    });

    row.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      showContextMenu(e.clientX, e.clientY, node);
    });

    wrapper.appendChild(row);

    if (node.type === "folder") {
      const children = document.createElement("div");
      children.className =
        "tree-children" +
        (state.collapsedFolders.has(node.path) ? " collapsed" : "");
      node.children.forEach((child) =>
        children.appendChild(buildTreeNode(child, depth + 1, q)),
      );
      wrapper.appendChild(children);
    }

    return wrapper;
  }

  function highlightMatch(text, q) {
    const idx = text.toLowerCase().indexOf(q);
    if (idx === -1) return escHtml(text);
    return (
      escHtml(text.slice(0, idx)) +
      `<mark>${escHtml(text.slice(idx, idx + q.length))}</mark>` +
      escHtml(text.slice(idx + q.length))
    );
  }

  function escHtml(s) {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  function toggleFolder(path) {
    if (state.collapsedFolders.has(path)) {
      state.collapsedFolders.delete(path);
    } else {
      state.collapsedFolders.add(path);
    }
    renderFileTree();
  }

  // ─── File open / tabs ─────────────────────────────────────────────────────

  // filePath here is vault-relative (e.g. "folder/note.md")
  async function openFile(filePath) {
    const existing = state.openTabs.find(
      (t) => t.file === filePath && t.vault === state.currentVault,
    );
    if (existing) {
      state.activeTab = filePath;
      renderTabs();
      activateEditorForTab(existing);
      return;
    }

    try {
      setStatus("", "Opening…");
      const repoPath = `${state.currentVault}/${filePath}`;
      const data = await ghGetFile(repoPath);
      if (!data) throw new Error("File not found in repo.");

      const name = filePath.split("/").pop();
      const tab = {
        vault: state.currentVault,
        file: filePath,
        name,
        dirty: false,
        content: data.content,
        sha: data.sha,
      };
      state.openTabs.push(tab);
      state.activeTab = filePath;
      setStatus("connected", "Connected");
      renderTabs();
      activateEditorForTab(tab);
    } catch (err) {
      setStatus("disconnected", "Error");
      showToast("Could not open file: " + err.message);
    }
  }

  function activateEditorForTab(tab) {
    hideSplash();
    dom.editor.value = tab.content;
    updateCharCount(tab.content);
    updateCursorPos();
    renderMarkdown(tab.content);
    renderFileTree();
  }

  function loadTabContent(filePath) {
    const tab = state.openTabs.find((t) => t.file === filePath);
    if (tab) activateEditorForTab(tab);
  }

  function getActiveTab() {
    return state.openTabs.find((t) => t.file === state.activeTab) || null;
  }

  function renderTabs() {
    dom.tabs.innerHTML = "";
    state.openTabs.forEach((tab) => {
      const el = document.createElement("div");
      el.className = "tab" + (tab.file === state.activeTab ? " active" : "");
      el.dataset.file = tab.file;

      const name = document.createElement("span");
      name.className = "tab-name";
      name.textContent = tab.name.replace(/\.md$/, "");
      name.title = tab.file;
      el.appendChild(name);

      if (tab.dirty) {
        const dot = document.createElement("span");
        dot.className = "tab-dirty";
        el.appendChild(dot);
      }

      const closeBtn = document.createElement("span");
      closeBtn.className = "tab-close";
      closeBtn.innerHTML = icons.x;
      closeBtn.title = "Close";
      closeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        closeTab(tab.file);
      });
      el.appendChild(closeBtn);

      el.addEventListener("click", () => {
        state.activeTab = tab.file;
        renderTabs();
        loadTabContent(tab.file);
      });

      dom.tabs.appendChild(el);
    });

    const activeEl = dom.tabs.querySelector(".tab.active");
    if (activeEl)
      activeEl.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  function closeTab(filePath) {
    const tab = state.openTabs.find((t) => t.file === filePath);
    if (tab && tab.dirty) {
      saveFile(tab);
    }
    state.openTabs = state.openTabs.filter((t) => t.file !== filePath);
    if (state.activeTab === filePath) {
      state.activeTab = state.openTabs.length
        ? state.openTabs[state.openTabs.length - 1].file
        : null;
    }
    renderTabs();
    if (state.activeTab) {
      loadTabContent(state.activeTab);
    } else {
      dom.editor.value = "";
      dom.preview.innerHTML =
        '<p class="preview-placeholder">Preview will appear here.</p>';
      showSplash();
    }
  }

  // ─── Saving (GitHub commit) ───────────────────────────────────────────────
  let saveTimer = null;

  function scheduleSave(tab) {
    clearTimeout(saveTimer);
    dom.saveIndicator.className = "save-indicator visible unsaved";
    dom.saveText.textContent = "Unsaved";
    saveTimer = setTimeout(() => saveFile(tab), 1500);
  }

  async function saveFile(tab) {
    if (!tab) return;
    try {
      const repoPath = `${tab.vault}/${tab.file}`;
      const result = await ghPutFile(
        repoPath,
        tab.content,
        tab.sha,
        `update ${tab.file}`,
      );
      // Update the sha so subsequent saves work
      if (result && result.content && result.content.sha) {
        tab.sha = result.content.sha;
      } else {
        // Re-fetch sha to stay in sync
        const fresh = await ghGetFile(repoPath);
        if (fresh) tab.sha = fresh.sha;
      }
      // Update flat tree sha
      const treeItem = state.flatTree.find((i) => i.path === repoPath);
      if (treeItem) treeItem.sha = tab.sha;

      tab.dirty = false;
      renderTabs();
      dom.saveIndicator.className = "save-indicator visible";
      dom.saveText.textContent = "Saved";
      setTimeout(() => dom.saveIndicator.classList.remove("visible"), 2000);
    } catch (err) {
      showToast("Save failed: " + err.message);
      dom.saveIndicator.className = "save-indicator visible unsaved";
      dom.saveText.textContent = "Save failed";
    }
  }

  // ─── Markdown rendering (client-side via marked) ──────────────────────────
  let renderTimer = null;

  function renderMarkdown(markdown) {
    if (state.previewMode === "editor") return;
    try {
      dom.preview.innerHTML = marked.parse(markdown || "");
      dom.preview
        .querySelectorAll('input[type="checkbox"]')
        .forEach((cb) => (cb.disabled = true));
    } catch (e) {
      dom.preview.innerHTML = `<p style="color:var(--red)">Preview error.</p>`;
    }
  }

  // ─── Editor events ────────────────────────────────────────────────────────

  dom.editor.addEventListener("input", () => {
    const tab = getActiveTab();
    if (!tab) return;
    tab.content = dom.editor.value;
    tab.dirty = true;
    updateCharCount(tab.content);
    scheduleSave(tab);
    clearTimeout(renderTimer);
    renderTimer = setTimeout(() => renderMarkdown(tab.content), 80);
  });

  dom.editor.addEventListener("keydown", (e) => {
    if (e.key === "Tab") {
      e.preventDefault();
      const start = dom.editor.selectionStart;
      const end = dom.editor.selectionEnd;
      const spaces = "  ";
      if (e.shiftKey) {
        const before = dom.editor.value.substring(0, start);
        const selected = dom.editor.value.substring(start, end);
        const after = dom.editor.value.substring(end);
        const dedented = selected
          .split("\n")
          .map((line) =>
            line.startsWith("  ")
              ? line.slice(2)
              : line.startsWith(" ")
                ? line.slice(1)
                : line,
          )
          .join("\n");
        dom.editor.value = before + dedented + after;
        dom.editor.selectionStart = start;
        dom.editor.selectionEnd = start + dedented.length;
      } else {
        dom.editor.value =
          dom.editor.value.substring(0, start) +
          spaces +
          dom.editor.value.substring(end);
        dom.editor.selectionStart = dom.editor.selectionEnd =
          start + spaces.length;
      }
      dom.editor.dispatchEvent(new Event("input"));
    }

    if ((e.ctrlKey || e.metaKey) && e.key === "s") {
      e.preventDefault();
      const tab = getActiveTab();
      if (tab) {
        clearTimeout(saveTimer);
        saveFile(tab);
      }
    }

    if ((e.ctrlKey || e.metaKey) && e.key === "p") {
      e.preventDefault();
      cyclePreviewMode();
    }
  });

  dom.editor.addEventListener("keyup", updateCursorPos);
  dom.editor.addEventListener("click", updateCursorPos);

  function updateCharCount(text) {
    const len = (text || "").length;
    dom.charCount.textContent =
      len === 1 ? "1 char" : `${len.toLocaleString()} chars`;
  }

  function updateCursorPos() {
    const val = dom.editor.value;
    const start = dom.editor.selectionStart;
    const lines = val.substring(0, start).split("\n");
    const ln = lines.length;
    const col = lines[lines.length - 1].length + 1;
    dom.cursorPos.textContent = `Ln ${ln}, Col ${col}`;
  }

  // ─── Preview mode ─────────────────────────────────────────────────────────

  function cyclePreviewMode() {
    const modes = ["split", "preview", "editor"];
    const idx = modes.indexOf(state.previewMode);
    state.previewMode = modes[(idx + 1) % modes.length];
    applyPreviewMode();
  }

  function applyPreviewMode() {
    dom.panes.classList.remove("preview-only", "editor-only");
    if (state.previewMode === "preview")
      dom.panes.classList.add("preview-only");
    if (state.previewMode === "editor") dom.panes.classList.add("editor-only");

    dom.btnTogglePreview.classList.toggle(
      "active",
      state.previewMode === "preview",
    );

    if (state.previewMode !== "editor") {
      const tab = getActiveTab();
      if (tab) renderMarkdown(tab.content);
    }
  }

  dom.btnTogglePreview.addEventListener("click", cyclePreviewMode);

  // ─── Toolbar copy ─────────────────────────────────────────────────────────
  dom.btnCopy.addEventListener("click", () => {
    const tab = getActiveTab();
    if (!tab) {
      showToast("No file open.");
      return;
    }
    navigator.clipboard
      .writeText(tab.content)
      .then(() => showToast("Markdown copied!"))
      .catch(() => showToast("Copy failed."));
  });

  // ─── Splash ───────────────────────────────────────────────────────────────
  function showSplash() {
    dom.noFileSplash.classList.remove("hidden");
  }
  function hideSplash() {
    dom.noFileSplash.classList.add("hidden");
  }

  // ─── New file ─────────────────────────────────────────────────────────────
  dom.btnNewFile.addEventListener("click", () => {
    if (!state.currentVault) {
      showToast("Select a vault first.");
      return;
    }
    createNewFileModal();
  });

  function createNewFileModal(folderPrefix = "") {
    promptModal({
      title: "New note",
      placeholder: "Untitled",
      confirm: "Create",
      hint: folderPrefix
        ? `Inside folder: ${folderPrefix}`
        : "Creates a .md file in the vault root.",
      validate: (name) => {
        if (!name.trim()) return "Name cannot be empty.";
      },
      onConfirm: async (name) => {
        let fileName = name.trim();
        if (!fileName.endsWith(".md")) fileName += ".md";
        const filePath = folderPrefix
          ? `${folderPrefix}/${fileName}`
          : fileName;
        const repoPath = `${state.currentVault}/${filePath}`;
        try {
          const initial = `# ${fileName.replace(/\.md$/, "")}\n\n`;
          const result = await ghPutFile(
            repoPath,
            initial,
            null,
            `create ${filePath}`,
          );
          // Add to flat tree
          const sha = result?.content?.sha || null;
          state.flatTree.push({ type: "blob", path: repoPath, sha });
          await refreshTree();
          await openFile(filePath);
          showToast(`Created "${fileName}"`);
        } catch (err) {
          showToast(err.message);
        }
      },
    });
  }

  // ─── New folder ───────────────────────────────────────────────────────────
  // GitHub has no concept of empty folders — we create a .gitkeep placeholder.
  dom.btnNewFolder.addEventListener("click", () => {
    if (!state.currentVault) {
      showToast("Select a vault first.");
      return;
    }
    createNewFolderModal();
  });

  function createNewFolderModal(parentPath = "") {
    promptModal({
      title: "New folder",
      placeholder: "Folder name",
      confirm: "Create",
      hint: parentPath
        ? `Inside: ${parentPath}`
        : "Creates a folder in the vault root.",
      validate: (name) => {
        if (!name.trim()) return "Name cannot be empty.";
      },
      onConfirm: async (name) => {
        const folderPath = parentPath
          ? `${parentPath}/${name.trim()}`
          : name.trim();
        const keepPath = `${folderPath}/.gitkeep`;
        const repoPath = `${state.currentVault}/${keepPath}`;
        try {
          const result = await ghPutFile(
            repoPath,
            "",
            null,
            `create folder ${folderPath}`,
          );
          const sha = result?.content?.sha || null;
          state.flatTree.push({ type: "blob", path: repoPath, sha });
          await refreshTree();
          showToast(`Folder "${name.trim()}" created.`);
        } catch (err) {
          showToast(err.message);
        }
      },
    });
  }

  // ─── Collapse all ─────────────────────────────────────────────────────────
  dom.btnCollapseAll.addEventListener("click", () => {
    function collectFolders(nodes) {
      nodes.forEach((n) => {
        if (n.type === "folder") {
          state.collapsedFolders.add(n.path);
          collectFolders(n.children);
        }
      });
    }
    collectFolders(state.tree);
    renderFileTree();
  });

  // ─── Vault dropdown ───────────────────────────────────────────────────────
  dom.vaultSwitcher.addEventListener("click", (e) => {
    e.stopPropagation();
    const open = !dom.vaultDropdown.hidden;
    if (open) closeDropdown();
    else openDropdown();
  });

  function openDropdown() {
    const rect = dom.vaultSwitcher.getBoundingClientRect();
    dom.vaultDropdown.style.top = rect.bottom + 6 + "px";
    dom.vaultDropdown.style.left = rect.left + "px";
    dom.vaultDropdown.hidden = false;
    dom.vaultSwitcher.classList.add("open");
    renderVaultList();
  }

  function closeDropdown() {
    dom.vaultDropdown.hidden = true;
    dom.vaultSwitcher.classList.remove("open");
  }

  dom.btnNewVault.addEventListener("click", () => {
    closeDropdown();
    promptModal({
      title: "New vault",
      placeholder: "Vault name",
      confirm: "Create",
      validate: (name) => {
        if (!name.trim()) return "Name cannot be empty.";
        if (state.vaults.includes(name.trim()))
          return "A vault with that name already exists.";
      },
      onConfirm: async (name) => {
        try {
          await createVaultWithSeed(name.trim());
          await refreshFlatTree();
          rebuildVaultList();
          await switchVault(name.trim());
          showToast(`Vault "${name.trim()}" created!`);
        } catch (err) {
          showToast(err.message);
        }
      },
    });
  });

  // ─── Search ───────────────────────────────────────────────────────────────
  dom.sidebarSearch.addEventListener("input", () => {
    state.searchQuery = dom.sidebarSearch.value;
    dom.searchClear.classList.toggle("visible", !!state.searchQuery);
    renderFileTree();
  });

  dom.searchClear.addEventListener("click", () => {
    dom.sidebarSearch.value = "";
    state.searchQuery = "";
    dom.searchClear.classList.remove("visible");
    renderFileTree();
  });

  // ─── Context menu ─────────────────────────────────────────────────────────
  function showContextMenu(x, y, node) {
    state.contextTarget = {
      type: node.type,
      path: node.path,
      vault: state.currentVault,
    };

    const newFileInFolder = dom.contextMenu.querySelector(
      '[data-action="new-file-in-folder"]',
    );
    newFileInFolder.style.display = node.type === "folder" ? "" : "none";

    dom.contextMenu.hidden = false;
    const menuW = 200,
      menuH = 140;
    let cx = x,
      cy = y;
    if (x + menuW > window.innerWidth) cx = window.innerWidth - menuW - 8;
    if (y + menuH > window.innerHeight) cy = window.innerHeight - menuH - 8;
    dom.contextMenu.style.left = cx + "px";
    dom.contextMenu.style.top = cy + "px";
  }

  function closeContextMenu() {
    dom.contextMenu.hidden = true;
    state.contextTarget = null;
  }

  dom.contextMenu.querySelectorAll(".ctx-item").forEach((item) => {
    item.addEventListener("click", async () => {
      const action = item.dataset.action;
      const target = state.contextTarget;
      closeContextMenu();
      if (!target) return;

      // ── Rename ──────────────────────────────────────────────────────────
      if (action === "rename") {
        const isFile = target.type === "file";
        const currentName = target.path.split("/").pop();
        promptModal({
          title: `Rename ${isFile ? "note" : "folder"}`,
          initial: isFile ? currentName.replace(/\.md$/, "") : currentName,
          placeholder: currentName,
          confirm: "Rename",
          validate: (name) => {
            if (!name.trim()) return "Name cannot be empty.";
          },
          onConfirm: async (name) => {
            try {
              const parent = target.path.includes("/")
                ? target.path.substring(0, target.path.lastIndexOf("/"))
                : "";

              if (isFile) {
                let newName = name.trim();
                if (!newName.endsWith(".md")) newName += ".md";
                const newPath = parent ? `${parent}/${newName}` : newName;
                const oldRepoPath = `${target.vault}/${target.path}`;
                const newRepoPath = `${target.vault}/${newPath}`;

                const data = await ghGetFile(oldRepoPath);
                if (!data) throw new Error("Source file not found.");
                await ghPutFile(
                  newRepoPath,
                  data.content,
                  null,
                  `rename: ${target.path} -> ${newPath}`,
                );
                await ghDeleteFile(
                  oldRepoPath,
                  data.sha,
                  `rename cleanup: ${target.path}`,
                );

                // Update open tab
                const tab = state.openTabs.find((t) => t.file === target.path);
                if (tab) {
                  tab.file = newPath;
                  tab.name = newName;
                  if (state.activeTab === target.path)
                    state.activeTab = newPath;
                }
                renderTabs();
              } else {
                // Rename folder: move all files under it
                const newFolderName = name.trim();
                const newFolderPath = parent
                  ? `${parent}/${newFolderName}`
                  : newFolderName;
                const oldPrefix = `${target.vault}/${target.path}/`;
                const newPrefix = `${target.vault}/${newFolderPath}/`;

                const filesToMove = state.flatTree.filter(
                  (i) => i.type === "blob" && i.path.startsWith(oldPrefix),
                );
                for (const f of filesToMove) {
                  const data = await ghGetFile(f.path);
                  if (!data) continue;
                  const newRepoPath =
                    newPrefix + f.path.slice(oldPrefix.length);
                  await ghPutFile(
                    newRepoPath,
                    data.content,
                    null,
                    `rename folder`,
                  );
                  await ghDeleteFile(f.path, f.sha, `rename folder cleanup`);
                }

                // Update open tabs
                const tabOldPrefix = target.path + "/";
                const tabNewPrefix = newFolderPath + "/";
                state.openTabs.forEach((t) => {
                  if (
                    t.vault === target.vault &&
                    t.file.startsWith(tabOldPrefix)
                  ) {
                    const wasActive = t.file === state.activeTab;
                    t.file = tabNewPrefix + t.file.slice(tabOldPrefix.length);
                    if (wasActive) state.activeTab = t.file;
                  }
                });
                renderTabs();
              }

              await refreshFlatTree();
              await refreshTree();
              showToast("Renamed successfully.");
            } catch (err) {
              showToast(err.message);
            }
          },
        });
      }

      // ── New file in folder ───────────────────────────────────────────────
      if (action === "new-file-in-folder" && target.type === "folder") {
        createNewFileModal(target.path);
      }

      // ── Delete ───────────────────────────────────────────────────────────
      if (action === "delete") {
        const isFile = target.type === "file";
        const name = target.path.split("/").pop();
        confirmModal({
          title: `Delete ${isFile ? "note" : "folder"}`,
          message: isFile
            ? `Delete "${name.replace(/\.md$/, "")}"? This cannot be undone.`
            : `Delete folder "${name}" and all its contents? This cannot be undone.`,
          confirmLabel: "Delete",
          onConfirm: async () => {
            try {
              if (isFile) {
                const repoPath = `${target.vault}/${target.path}`;
                const data = await ghGetFile(repoPath);
                if (data)
                  await ghDeleteFile(
                    repoPath,
                    data.sha,
                    `delete ${target.path}`,
                  );
                closeTab(target.path);
                state.flatTree = state.flatTree.filter(
                  (i) => i.path !== repoPath,
                );
              } else {
                const prefix = `${target.vault}/${target.path}/`;
                const toDelete = state.flatTree.filter(
                  (i) => i.type === "blob" && i.path.startsWith(prefix),
                );
                for (const f of toDelete) {
                  await ghDeleteFile(f.path, f.sha, `delete folder`);
                }
                state.flatTree = state.flatTree.filter(
                  (i) => !i.path.startsWith(prefix),
                );

                // Close tabs under folder
                const tabPrefix = target.path + "/";
                [...state.openTabs].forEach((t) => {
                  if (t.vault === target.vault && t.file.startsWith(tabPrefix))
                    closeTab(t.file);
                });
              }

              await refreshTree();
              showToast("Deleted.");
            } catch (err) {
              showToast(err.message);
            }
          },
        });
      }
    });
  });

  // ─── Sidebar resize ───────────────────────────────────────────────────────
  let sidebarDragging = false;

  dom.sidebarResize.addEventListener("mousedown", (e) => {
    e.preventDefault();
    sidebarDragging = true;
    dom.sidebarResize.classList.add("dragging");
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  });

  document.addEventListener("mousemove", (e) => {
    if (!sidebarDragging) return;
    const minW = 160,
      maxW = 480;
    const newW = Math.min(maxW, Math.max(minW, e.clientX));
    dom.sidebar.style.width = newW + "px";
    document.documentElement.style.setProperty("--sidebar-width", newW + "px");
  });

  document.addEventListener("mouseup", () => {
    if (!sidebarDragging) return;
    sidebarDragging = false;
    dom.sidebarResize.classList.remove("dragging");
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
  });

  // ─── Editor/Preview pane divider ──────────────────────────────────────────
  let paneDragging = false;

  dom.paneDivider.addEventListener("mousedown", (e) => {
    e.preventDefault();
    paneDragging = true;
    dom.paneDivider.classList.add("dragging");
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  });

  document.addEventListener("mousemove", (e) => {
    if (!paneDragging) return;
    const panesRect = dom.panes.getBoundingClientRect();
    const offset = e.clientX - panesRect.left;
    const total = panesRect.width;
    const min = 200;
    const clamped = Math.min(total - min, Math.max(min, offset));
    const pct = (clamped / total) * 100;
    dom.paneEditor.style.flex = "none";
    dom.paneEditor.style.width = pct + "%";
    dom.panePreview.style.flex = "1";
    dom.panePreview.style.width = "";
  });

  document.addEventListener("mouseup", () => {
    if (!paneDragging) return;
    paneDragging = false;
    dom.paneDivider.classList.remove("dragging");
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
  });

  // ─── Global dismissals ────────────────────────────────────────────────────
  document.addEventListener("click", (e) => {
    if (
      !dom.vaultDropdown.hidden &&
      !dom.vaultDropdown.contains(e.target) &&
      !dom.vaultSwitcher.contains(e.target)
    )
      closeDropdown();
    if (!dom.contextMenu.hidden && !dom.contextMenu.contains(e.target))
      closeContextMenu();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeDropdown();
      closeContextMenu();
      closeModal();
      closeConfirmModal();
    }
  });

  // ─── Modal helpers ────────────────────────────────────────────────────────
  let _modalOnConfirm = null;
  let _modalValidate = null;

  function promptModal({
    title,
    placeholder = "",
    initial = "",
    confirm = "OK",
    hint = "",
    validate,
    onConfirm,
  }) {
    dom.modalTitle.textContent = title;
    dom.modalInput.placeholder = placeholder;
    dom.modalInput.value = initial;
    dom.modalHint.textContent = hint;
    dom.modalHint.className = "modal-hint";
    dom.modalConfirm.textContent = confirm;
    _modalOnConfirm = onConfirm;
    _modalValidate = validate || null;

    dom.modalBackdrop.hidden = false;
    dom.modal.hidden = false;
    requestAnimationFrame(() => {
      dom.modalInput.focus();
      dom.modalInput.select();
    });
  }

  function closeModal() {
    dom.modal.hidden = true;
    dom.modalBackdrop.hidden = true;
    _modalOnConfirm = null;
    _modalValidate = null;
  }

  async function handleModalConfirm() {
    const val = dom.modalInput.value;
    if (_modalValidate) {
      const err = _modalValidate(val);
      if (err) {
        dom.modalHint.textContent = err;
        dom.modalHint.className = "modal-hint error";
        dom.modalInput.focus();
        return;
      }
    }
    const cb = _modalOnConfirm;
    closeModal();
    if (cb) await cb(val);
  }

  dom.modalConfirm.addEventListener("click", handleModalConfirm);
  dom.modalCancel.addEventListener("click", closeModal);
  dom.modalClose.addEventListener("click", closeModal);
  dom.modal.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      handleModalConfirm();
    }
  });

  // ─── Confirm modal ────────────────────────────────────────────────────────
  let _confirmOnConfirm = null;

  function confirmModal({
    title,
    message,
    confirmLabel = "Confirm",
    onConfirm,
  }) {
    dom.confirmTitle.textContent = title;
    dom.confirmMsg.textContent = message;
    dom.confirmOk.textContent = confirmLabel;
    _confirmOnConfirm = onConfirm;

    dom.modalBackdrop.hidden = false;
    dom.confirmModal.hidden = false;
    requestAnimationFrame(() => dom.confirmOk.focus());
  }

  function closeConfirmModal() {
    dom.confirmModal.hidden = true;
    dom.modalBackdrop.hidden = true;
    _confirmOnConfirm = null;
  }

  dom.confirmOk.addEventListener("click", async () => {
    const cb = _confirmOnConfirm;
    closeConfirmModal();
    if (cb) await cb();
  });
  dom.confirmCancel.addEventListener("click", closeConfirmModal);

  // ─── Toast ────────────────────────────────────────────────────────────────
  let toastTimer = null;
  function showToast(msg, duration = 2400) {
    dom.toast.textContent = msg;
    dom.toast.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => dom.toast.classList.remove("show"), duration);
  }

  // ─── Inline icon SVGs ─────────────────────────────────────────────────────
  const icons = {
    chevronRight: `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>`,
    folder: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`,
    file: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>`,
    x: `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`,
    pencil: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>`,
    trash: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>`,
  };

  function makeIconBtn(svgStr, title, onClick) {
    const btn = document.createElement("button");
    btn.innerHTML = svgStr;
    btn.title = title;
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      onClick();
    });
    return btn;
  }

  // ─── Boot ─────────────────────────────────────────────────────────────────
  (function init() {
    // Configure marked
    marked.use({ gfm: true, breaks: true });

    const creds = loadCredentials();
    if (creds.pat && creds.owner && creds.repo) {
      // Try to auto-login with saved credentials
      state.pat = creds.pat;
      state.owner = creds.owner;
      state.repo = creds.repo;
      state.branch = creds.branch;
      hideLoginScreen();
      setStatus("", "Connecting…");
      loadVaults().catch(() => {
        state.pat = null;
        showLoginScreen(
          "Session expired or credentials invalid. Please sign in again.",
        );
        setStatus("disconnected", "Disconnected");
      });
    } else {
      showLoginScreen();
      setStatus("disconnected", "Not signed in");
    }
  })();
})();
