function tavernGuideClientId() {
    const cryptoApi = typeof crypto !== "undefined" ? crypto : null;
    if (cryptoApi && typeof cryptoApi.randomUUID === "function") return cryptoApi.randomUUID();
    return "guide-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
}

function tavernGuideErrorMessage(error) {
    return String(error && error.message || error || "");
}

function tavernGuideCloneDraftEntries(entries) {
    return (Array.isArray(entries) ? entries : []).map(function (entry) {
        return {
            id: entry && entry.id || tavernGuideClientId(),
            title: String(entry && entry.title || ""),
            text: String(entry && entry.text || ""),
            enabled: !(entry && entry.enabled === false),
            group: String(entry && entry.group || ""),
            createdAt: Number(entry && entry.createdAt) || Date.now()
        };
    });
}

function tavernGuideNormalizeDraft(entries, preferredId) {
    const next = tavernGuideCloneDraftEntries(entries).map(function (entry) {
        entry.group = entry.group.trim();
        return entry;
    });
    const groups = new Map();
    for (const entry of next) {
        if (!entry.group) continue;
        if (!groups.has(entry.group)) groups.set(entry.group, []);
        groups.get(entry.group).push(entry);
    }
    for (const members of groups.values()) {
        const preferred = preferredId && members.find(function (entry) { return entry.id === preferredId && entry.enabled; });
        const active = members.find(function (entry) { return entry.enabled; });
        const keep = preferred || active || members[0];
        for (const entry of members) entry.enabled = entry === keep;
    }
    return next;
}

function tavernGuideToggleDraft(entries, id, enabled) {
    const next = tavernGuideCloneDraftEntries(entries);
    const target = next.find(function (entry) { return entry.id === id; });
    if (!target) return next;
    if (target.group.trim()) {
        if (enabled === false) return tavernGuideNormalizeDraft(next);
        for (const entry of next) {
            if (entry.group.trim() === target.group.trim()) entry.enabled = entry.id === id;
        }
        return tavernGuideNormalizeDraft(next, id);
    }
    target.enabled = enabled !== false;
    return tavernGuideNormalizeDraft(next);
}

function tavernGuideAssignGroup(entries, id, group) {
    const next = tavernGuideCloneDraftEntries(entries);
    const target = next.find(function (entry) { return entry.id === id; });
    if (!target) return next;
    target.group = String(group || "").trim();
    if (!target.group) return tavernGuideNormalizeDraft(next);
    const others = next.filter(function (entry) { return entry.id !== id && entry.group.trim() === target.group; });
    if (!others.some(function (entry) { return entry.enabled; })) target.enabled = true;
    return tavernGuideNormalizeDraft(next, target.enabled ? id : "");
}

function tavernGuideRemoveDraft(entries, id) {
    return tavernGuideNormalizeDraft(tavernGuideCloneDraftEntries(entries).filter(function (entry) { return entry.id !== id; }));
}

function tavernGuideSwapDraft(entries, index, delta) {
    const next = tavernGuideCloneDraftEntries(entries);
    const target = index + delta;
    if (index < 0 || target < 0 || index >= next.length || target >= next.length) return next;
    const item = next[index];
    next[index] = next[target];
    next[target] = item;
    return next;
}

function tavernGuideDraftValidation(name, entries) {
    const schemeName = String(name || "").trim();
    if (!schemeName || schemeName.length > 80) return "请输入 1 至 80 字的方案名称";
    if (!Array.isArray(entries) || entries.length < 1) return "方案至少需要一条条目";
    if (entries.length > 20) return "方案最多保留 20 条条目";
    for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index];
        if (String(entry.title || "").trim().length > 60) return "第 " + (index + 1) + " 条标题最多 60 字";
        if (String(entry.group || "").trim().length > 40) return "第 " + (index + 1) + " 条的单选组名称最多 40 字";
        const text = String(entry.text || "").trim();
        if (!text) return "第 " + (index + 1) + " 条正文不能为空";
        if (text.length > 2000) return "第 " + (index + 1) + " 条正文最多 2000 字";
    }
    const groups = new Map();
    for (const entry of entries) {
        const group = String(entry.group || "").trim();
        if (!group) continue;
        if (!groups.has(group)) groups.set(group, []);
        groups.get(group).push(entry);
    }
    for (const [group, members] of groups) {
        const active = members.filter(function (entry) { return entry.enabled !== false; }).length;
        if (active === 0) return "单选组“" + group + "”需要选中一条";
        if (active > 1) return "单选组“" + group + "”只能选中一条";
    }
    return "";
}

function tavernGuideBlocks(guides) {
    const list = Array.isArray(guides) ? guides : [];
    const blocks = [];
    for (let index = 0; index < list.length; index += 1) {
        const guide = list[index] || {};
        const key = guide.schemeId ? "scheme:" + guide.schemeId : "local";
        let block = blocks[blocks.length - 1];
        if (!block || block.key !== key) {
            block = { key: key, local: !guide.schemeId, schemeId: guide.schemeId || "", schemeName: guide.schemeName || "", entries: [] };
            blocks.push(block);
        }
        block.entries.push({ guide: guide, index: index });
    }
    return blocks;
}

function GuideInGameSection(props) {
    const h = React.createElement;
    const sessionId = props.sessionId;
    const guides = Array.isArray(props.guides) ? props.guides : [];
    const askConfirm = useTavernConfirm(sessionId);
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState("");
    const [notice, setNotice] = React.useState("");
    const [usage, setUsage] = React.useState({});
    const [cardUsage, setCardUsage] = React.useState({});
    const [editingId, setEditingId] = React.useState("");
    const [draft, setDraft] = React.useState(null);
    const [expandedIds, setExpandedIds] = React.useState({});
    const [expandedSchemes, setExpandedSchemes] = React.useState({});
    const [optimisticEnabled, setOptimisticEnabled] = React.useState({});
    const schemeIds = Array.from(new Set(guides.map(function (guide) { return guide && guide.schemeId; }).filter(Boolean)));
    const schemeKey = schemeIds.join("\u0000");

    async function refreshUsage() {
        if (!schemeIds.length) { setUsage({}); setCardUsage({}); return; }
        try {
            const result = await rpc("listGuideLibrary", {}, sessionId);
            setUsage(result && result.usage || {});
            setCardUsage(result && result.cardUsage || {});
        } catch (_) { /* usage is informational */ }
    }
    React.useEffect(function () {
        let active = true;
        if (!schemeKey) { setUsage({}); setCardUsage({}); return undefined; }
        rpc("listGuideLibrary", {}, sessionId).then(function (result) {
            if (active) { setUsage(result && result.usage || {}); setCardUsage(result && result.cardUsage || {}); }
        }).catch(function () {});
        function onData(event) {
            if (tavernDataChangeAffects(event, ["guide-library"], "guide-library")) void refreshUsage();
        }
        window.addEventListener("dsh-tavern-data-changed", onData);
        return function () { active = false; window.removeEventListener("dsh-tavern-data-changed", onData); };
    }, [sessionId, schemeKey]);
    React.useEffect(function () {
        setOptimisticEnabled(function (current) {
            let changed = false;
            const next = Object.assign({}, current);
            for (const item of guides) {
                if (!item || !Object.prototype.hasOwnProperty.call(next, item.id)) continue;
                if ((item.enabled !== false) === next[item.id]) { delete next[item.id]; changed = true; }
            }
            return changed ? next : current;
        });
    }, [guides]);

    function scopeOf(guide) { return guide && guide.schemeId ? "scheme:" + guide.schemeId : "local"; }
    function canMove(guide, delta) {
        const index = guides.findIndex(function (item) { return item && item.id === guide.id; });
        const neighbor = guides[index + delta];
        return Boolean(neighbor && scopeOf(neighbor) === scopeOf(guide));
    }
    async function perform(action, success, after, onError) {
        if (busy) return;
        setBusy(true); setError(""); setNotice("");
        try {
            await action();
            if (after) after();
            liveTavernView.invalidate(sessionId);
            if (success) setNotice(success);
        } catch (err) {
            if (onError) onError();
            setError(tavernGuideErrorMessage(err));
        } finally {
            setBusy(false);
        }
    }
    function toggleEntry(guide, enabled) {
        if (busy) return;
        const shared = Boolean(guide.schemeId);
        const nextEnabled = enabled === true;
        const grouped = Boolean(String(guide.group || "").trim());
        const scope = scopeOf(guide);
        const group = String(guide.group || "").trim();
        const targets = guides.filter(function (item) {
            if (!item) return false;
            if (!grouped) return item.id === guide.id;
            return scopeOf(item) === scope && String(item.group || "").trim() === group;
        }).map(function (item) { return item.id; });
        setOptimisticEnabled(function (current) {
            const next = Object.assign({}, current);
            for (const item of guides) {
                if (!item) continue;
                if (grouped) {
                    if (scopeOf(item) !== scope || String(item.group || "").trim() !== group) continue;
                } else if (item.id !== guide.id) continue;
                const value = grouped ? (item.id === guide.id && nextEnabled) : nextEnabled;
                if ((item.enabled !== false) === value) delete next[item.id];
                else next[item.id] = value;
            }
            return next;
        });
        return perform(function () {
            return rpc("updateGuideEntry", { id: guide.id, enabled: nextEnabled }, sessionId);
        }, shared ? "已更新此角色卡的开关。" : "", null, function () {
            setOptimisticEnabled(function (current) {
                const next = Object.assign({}, current);
                for (const id of targets) delete next[id];
                return next;
            });
        });
    }
    function moveEntry(guide, direction) {
        return perform(function () {
            return rpc("moveGuide", { id: guide.id, direction: direction }, sessionId);
        }, guide.schemeId ? "已同步共享方案的顺序。" : "");
    }
    async function deleteEntry(guide) {
        if (guide.schemeId) {
            const count = Number(usage[guide.schemeId]) || 0;
            const cards = Number(cardUsage[guide.schemeId]) || 0;
            if (!await askConfirm("会同步修改 Guide 库和所有使用该方案的" + (cards > 0 || count > 0 ? "角色卡（" + (cards > 0 ? cards + " 张卡" : "") + (cards > 0 && count > 0 ? "、" : "") + (count > 0 ? count + " 局" : "") + "）" : "对局") + "。", {
                title: "删除共享条目？", confirmText: "删除", danger: true
            })) return;
        }
        return perform(function () {
            return rpc("deleteGuide", { id: guide.id }, sessionId);
        }, guide.schemeId ? "已同步删除共享条目。" : "已删除本局条目。", function () {
            if (editingId === guide.id) { setEditingId(""); setDraft(null); }
        });
    }
    async function unlinkScheme(block) {
        const count = Number(usage[block.schemeId]) || 0;
        const cards = Number(cardUsage[block.schemeId]) || 0;
        if (!await askConfirm("只从本局移除这组共享 Guide，不会删除 Guide 库方案或其他对局。该方案目前被 " + (cards > 0 ? cards + " 张卡" : count + " 局") + "使用。", {
            title: "从本局移除共享方案？", confirmText: "从本局移除", danger: true
        })) return;
        return perform(function () {
            return rpc("unlinkGuideLibrary", { schemeId: block.schemeId }, sessionId);
        }, "已从本局移除共享方案，Guide 库与其他对局不受影响。");
    }
    function startEdit(guide) {
        setEditingId(guide.id);
        setDraft({ title: String(guide.title || ""), group: String(guide.group || ""), text: String(guide.text || "") });
        setError(""); setNotice("");
    }
    function saveEdit(guide) {
        const title = String(draft && draft.title || "").trim();
        const group = String(draft && draft.group || "").trim();
        const text = String(draft && draft.text || "").trim();
        if (!text) { setError("请填写条目正文"); return; }
        return perform(function () {
            return rpc("updateGuideEntry", { id: guide.id, title: title, group: group, text: text }, sessionId);
        }, guide.schemeId ? "已同步共享条目。" : "已保存本局条目。", function () {
            setEditingId(""); setDraft(null);
        });
    }
    function renderEditor(guide) {
        const grouped = Boolean(String(guide.group || "").trim());
        return h("div", { className: "fork-status-guide-edit" },
            h("input", { type: "text", className: "dsh-tavern-guide-field", value: draft.title, maxLength: 60, disabled: busy,
                placeholder: "短标题（可选）", "aria-label": "Guide 短标题", onChange: function (event) { setDraft(Object.assign({}, draft, { title: event.target.value })); } }),
            h("input", { type: "text", className: "dsh-tavern-guide-field", value: draft.group, maxLength: 40, disabled: busy,
                placeholder: "单选组（可选，同组只能启用一条）", "aria-label": "Guide 单选组", onChange: function (event) { setDraft(Object.assign({}, draft, { group: event.target.value })); } }),
            h("textarea", { className: "dsh-tavern-guide-field", rows: 3, value: draft.text, maxLength: 2000, disabled: busy,
                placeholder: groupCaption(guide), "aria-label": "Guide 正文", onChange: function (event) { setDraft(Object.assign({}, draft, { text: event.target.value })); } }),
            h("div", { className: "dsh-tavern-guide-actions" },
                h("button", { type: "button", className: "dsh-tavern-btn primary", disabled: busy, onClick: function () { void saveEdit(guide); } }, "保存"),
                h("button", { type: "button", className: "dsh-tavern-btn", disabled: busy, onClick: function () { setEditingId(""); setDraft(null); } }, "取消")
            )
        );
    }
    function groupCaption(guide) {
        return String(guide.title || "").trim() || (guide.group ? "单选组：" + guide.group : "正文要求");
    }
    function toggleExpanded(id) {
        setExpandedIds(function (current) { return Object.assign({}, current, { [id]: !current[id] }); });
    }
    function toggleScheme(key) {
        setExpandedSchemes(function (current) { return Object.assign({}, current, { [key]: !current[key] }); });
    }
    function renderEntry(guide, index) {
        const enabled = Object.prototype.hasOwnProperty.call(optimisticEnabled, guide.id)
            ? optimisticEnabled[guide.id]
            : guide.enabled !== false;
        const grouped = Boolean(String(guide.group || "").trim());
        const radioName = "tavern-guide-" + sessionId + "-" + (guide.schemeId || "local") + "-" + encodeURIComponent(String(guide.group || ""));
        const editing = editingId === guide.id;
        const expanded = Boolean(expandedIds[guide.id]);
        const bodyLength = String(guide.text || "").length;
        const title = String(guide.title || "").trim();
        const control = h("input", grouped
            ? { type: "radio", name: radioName, checked: enabled, disabled: busy || editing, title: guide.schemeId ? "此选择由同一角色卡的所有对局共用" : undefined,
                "aria-label": enabled ? "当前选中" : "选中此条", onChange: function () { if (!enabled) void toggleEntry(guide, true); } }
            : { type: "checkbox", checked: enabled, disabled: busy || editing, title: guide.schemeId ? "此开关由同一角色卡的所有对局共用" : undefined,
                "aria-label": enabled ? "停用这条 Guide" : "启用这条 Guide", onChange: function (event) { void toggleEntry(guide, event.target.checked); } });
        return h("div", { key: guide.id || index, className: "fork-status-guide-entry" + (enabled ? "" : " is-disabled") },
            h("div", { className: "fork-status-guide-entry-head" },
                h("label", { className: "fork-status-guide-enable", title: guide.schemeId ? "开关和单选按角色卡保存，同一张卡的所有对局共用" : undefined }, control, grouped ? (enabled ? "本组选中" : "未选中") : (enabled ? "启用" : "停用")),
                String(guide.group || "").trim() ? h("span", { className: "fork-status-guide-tag" }, "单选组：" + guide.group) : null,
                title ? h("strong", { className: "fork-status-guide-entry-title" }, title) : null,
                h("span", { className: "fork-status-guide-entry-count" }, bodyLength + " 字"),
                h("button", { type: "button", className: "fork-status-guide-entry-toggle", "aria-expanded": expanded, "aria-label": expanded ? "收起正文" : "展开正文", title: expanded ? "收起正文" : "展开正文", onClick: function () { toggleExpanded(guide.id); } }, expanded ? "收起正文" : "展开正文"),
                h("span", { className: "fork-status-guide-entry-tools" },
                    h("button", { type: "button", disabled: busy || editing || !canMove(guide, -1), title: guide.schemeId ? "上移（方案顺序同步到所有使用对局）" : "上移", "aria-label": "上移这条 Guide", onClick: function () { void moveEntry(guide, "up"); } }, "↑"),
                    h("button", { type: "button", disabled: busy || editing || !canMove(guide, 1), title: guide.schemeId ? "下移（方案顺序同步到所有使用对局）" : "下移", "aria-label": "下移这条 Guide", onClick: function () { void moveEntry(guide, "down"); } }, "↓"),
                    h("button", { type: "button", disabled: busy || editing, title: guide.schemeId ? "编辑共享条目会同步到所有使用该方案的对局；只改本卡内容请复制方案" : "编辑本局条目", onClick: function () { startEdit(guide); } }, "编辑"),
                    h("button", { type: "button", disabled: busy || editing, title: guide.schemeId ? "删除共享条目" : "删除本局条目", "aria-label": "删除这条 Guide", onClick: function () { void deleteEntry(guide); } }, "删除")
                )
            ),
            editing ? renderEditor(guide) : (expanded ? h("p", { className: "fork-status-guide-entry-text" }, guide.text) : null)
        );
    }
    const blocks = tavernGuideBlocks(guides);
    return h("div", { className: "dsh-tavern-guide-manager", "data-guide-manager": "session" },
        blocks.map(function (block) {
            const expanded = block.local ? true : Boolean(expandedSchemes[block.key]);
            return h("div", { key: block.key, className: "fork-status-guide-block" + (block.local ? " is-local" : " is-shared") },
                h("div", { className: "fork-status-guide-block-head" },
                    h("div", { className: "fork-status-guide-block-title" },
                        block.local ? null : h("button", { type: "button", className: "fork-status-guide-block-toggle", "aria-expanded": expanded, "aria-label": expanded ? "收起方案" : "展开方案", title: expanded ? "收起方案" : "展开方案", onClick: function () { toggleScheme(block.key); } }, expanded ? "▼" : "▶"),
                        block.local ? h("span", null, "本局单独条目") : h("strong", null, block.schemeName || "共享方案"),
                        block.local ? null : h("button", { type: "button", className: "fork-status-guide-block-action", disabled: busy, onClick: function () { void unlinkScheme(block); } }, "从本局移除")
                    )
                ),
                expanded ? block.entries.map(function (item) { return renderEntry(item.guide, item.index); }) : null
            );
        }),
        error ? h("p", { role: "alert", className: "fork-status-guide-error" }, error) : null,
        notice ? h("p", { role: "status", className: "fork-status-guide-notice" }, notice) : null
    );
}

function GuideLibraryTab(props) {
    const h = React.createElement;
    const sessionId = props.scope && props.scope.sessionId;
    const askConfirm = useTavernConfirm(sessionId);
    const [items, setItems] = React.useState(null);
    const [usage, setUsage] = React.useState({});
    const [cardUsage, setCardUsage] = React.useState({});
    const [editing, setEditing] = React.useState(null);
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState("");
    const [notice, setNotice] = React.useState("");
    const [expandedBodies, setExpandedBodies] = React.useState({});
    const [expandedSchemes, setExpandedSchemes] = React.useState({});

    async function refresh() {
        setError("");
        try {
            const result = await rpc("listGuideLibrary", {}, sessionId);
            setItems(Array.isArray(result && result.items) ? result.items : []);
            setUsage(result && result.usage || {});
            setCardUsage(result && result.cardUsage || {});
        } catch (err) { setError(tavernGuideErrorMessage(err)); }
    }
    React.useEffect(function () {
        void refresh();
        const onData = function (event) { if (tavernDataChangeAffects(event, ["guide-library"], "guide-library")) void refresh(); };
        window.addEventListener("dsh-tavern-data-changed", onData);
        return function () { window.removeEventListener("dsh-tavern-data-changed", onData); };
    }, [sessionId]);

    const draftJson = editing ? JSON.stringify({ name: editing.name, entries: editing.entries }) : "";
    const originalJson = editing ? JSON.stringify({ name: editing.originalName, entries: editing.originalEntries }) : "";
    const dirty = Boolean(editing && draftJson !== originalJson);
    const validation = editing ? tavernGuideDraftValidation(editing.name, editing.entries) : "";

    function updateEntries(updater) {
        setEditing(function (current) {
            if (!current) return current;
            return Object.assign({}, current, { entries: updater(tavernGuideCloneDraftEntries(current.entries)) });
        });
        setNotice(""); setError("");
    }
    function toggleBody(id) {
        setExpandedBodies(function (current) { return Object.assign({}, current, { [id]: !current[id] }); });
    }
    function toggleScheme(id) {
        setExpandedSchemes(function (current) { return Object.assign({}, current, { [id]: !current[id] }); });
    }
    function addDraftEntry() {
        const id = tavernGuideClientId();
        setExpandedBodies(function (current) { return Object.assign({}, current, { [id]: true }); });
        updateEntries(function (current) {
            return current.concat([{ id: id, title: "", text: "", enabled: true, group: "", createdAt: Date.now() }]);
        });
    }
    async function discardEditing() {
        if (!editing) return true;
        if (dirty && !await askConfirm("当前方案有未保存的修改，放弃后不会保留。", { title: "放弃未保存的修改？", confirmText: "放弃修改", danger: true })) return false;
        setEditing(null); setError(""); setNotice("");
        setExpandedBodies({});
        return true;
    }
    function createDraft() {
        void (async function () {
            if (!await discardEditing()) return;
            const blank = { id: tavernGuideClientId(), title: "", text: "", enabled: true, group: "", createdAt: Date.now() };
            setEditing({ id: "", originalName: "", originalEntries: [], name: "", entries: [blank] });
            setExpandedBodies({ [blank.id]: true });
            setError(""); setNotice("");
        })();
    }
    function editItem(item) {
        void (async function () {
            if (!await discardEditing()) return;
            const entries = tavernGuideCloneDraftEntries(item.entries);
            setEditing({ id: item.id, original: item, originalName: item.name, originalEntries: tavernGuideCloneDraftEntries(item.entries), name: item.name, entries: entries });
            setExpandedBodies({});
            setError(""); setNotice("");
        })();
    }
    async function saveEditing() {
        if (!editing || busy) return;
        const validationError = tavernGuideDraftValidation(editing.name, editing.entries);
        if (validationError) { setError(validationError); return; }
        const entries = tavernGuideCloneDraftEntries(editing.entries).map(function (entry) {
            return Object.assign({}, entry, { title: entry.title.trim(), text: entry.text.trim(), group: entry.group.trim() });
        });
        setBusy(true); setError(""); setNotice("");
        try {
            let result;
            if (editing.id) {
                result = await rpc("updateGuideLibrary", { id: editing.id, expected: editing.original, name: editing.name.trim(), entries: entries }, sessionId);
                setNotice(result && result.failed > 0
                    ? "已保存，但有 " + result.failed + " 个对局未能同步内容，请稍后再次保存以重试同步。"
                    : (result && result.affected > 0 ? "已保存，正文和结构已同步到 " + result.affected + " 个对局。" : "已保存。"));
            } else {
                result = await rpc("createGuideLibrary", { name: editing.name.trim(), entries: entries }, sessionId);
                setNotice("已创建共享方案。");
            }
            setEditing(null);
            setExpandedBodies({});
            await refresh();
            if (sessionId) liveTavernView.invalidate(sessionId);
            notifyTavernDataChanged(["guide-library"], "guide-library");
        } catch (err) { setError(tavernGuideErrorMessage(err)); }
        finally { setBusy(false); }
    }
    async function loadItem(item) {
        if (busy) return;
        setBusy(true); setError(""); setNotice("");
        try {
            await rpc("loadGuideLibrary", { id: item.id }, sessionId);
            if (sessionId) liveTavernView.invalidate(sessionId);
            await refresh();
            notifyTavernDataChanged(["guide-library"], "guide-library");
            setNotice("已加载到本局；正文和结构随 Guide 库同步，开关按角色卡保存。");
        } catch (err) { setError(tavernGuideErrorMessage(err)); }
        finally { setBusy(false); }
    }
    async function duplicateItem(item) {
        if (busy) return;
        setBusy(true); setError(""); setNotice("");
        try {
            const result = await rpc("duplicateGuideLibrary", { id: item.id, expected: item }, sessionId);
            await refresh();
            notifyTavernDataChanged(["guide-library"], "guide-library");
            const name = result && result.item && result.item.name || "副本";
            setNotice("已创建独立副本「" + name + "」，修改它不会影响原方案。");
        } catch (err) { setError(tavernGuideErrorMessage(err)); }
        finally { setBusy(false); }
    }
    async function removeItem(item) {
        if (busy) return;
        const count = Number(usage[item.id]) || 0;
        const cards = Number(cardUsage[item.id]) || 0;
        const message = count > 0 || cards > 0
            ? "该方案目前被 " + (cards > 0 ? cards + " 张卡" : "若干角色卡") + "、" + count + " 个对局使用。删除后会从这些对局移除整个方案条目，对局中的其他 Guide 不受影响。"
            : "删除后不可恢复；已经手动复制为本局 Guide 的内容不受影响。";
        if (!await askConfirm(message, { title: "删除 Guide 方案“" + item.name + "”？", confirmText: "删除", danger: true })) return;
        setBusy(true); setError(""); setNotice("");
        try {
            await rpc("deleteGuideLibrary", { id: item.id, expected: item }, sessionId);
            setEditing(null);
            setExpandedBodies({});
            await refresh();
            if (sessionId) liveTavernView.invalidate(sessionId);
            notifyTavernDataChanged(["guide-library"], "guide-library");
            setNotice(count > 0 || cards > 0 ? "已删除方案，并从 " + count + " 个对局移除了方案条目。" : "已删除方案。");
        } catch (err) { setError(tavernGuideErrorMessage(err)); }
        finally { setBusy(false); }
    }

    function renderLibraryEditor() {
        const groupNames = Array.from(new Set(editing.entries.map(function (entry) { return entry.group.trim(); }).filter(Boolean)));
        const groupListId = "dsh-tavern-guide-groups-" + (editing.id || "new");
        return h("section", { className: "dsh-tavern-guide-library dsh-tavern-guide-library-editing" },
            h("div", { className: "dsh-tavern-guide-heading" }, h("h3", null, editing.id ? "编辑方案" : "新建方案")),
            h("p", { className: "dsh-tavern-settings-desc" }, "保存后正文、顺序和增删会同步到加载该方案的对局；启用和单选仅作为新加载的默认值，已有角色卡各自保留选择。"),
            h("label", { className: "dsh-tavern-guide-field-label" }, "方案名称",
                h("input", { type: "text", className: "dsh-tavern-guide-field", value: editing.name, maxLength: 80, disabled: busy,
                    onChange: function (event) { setEditing(Object.assign({}, editing, { name: event.target.value })); setError(""); setNotice(""); } })),
            h("datalist", { id: groupListId }, groupNames.map(function (group) { return h("option", { key: group, value: group }); })),
            editing.entries.map(function (entry, index) {
                const grouped = Boolean(entry.group.trim());
                const expanded = Boolean(expandedBodies[entry.id]);
                const radioName = "tavern-guide-draft-" + (editing.id || "new") + "-" + encodeURIComponent(entry.group);
                const toggle = h("input", grouped
                    ? { type: "radio", name: radioName, checked: entry.enabled !== false, disabled: busy,
                        onChange: function () { updateEntries(function (current) { return tavernGuideToggleDraft(current, entry.id, true); }); } }
                    : { type: "checkbox", checked: entry.enabled !== false, disabled: busy,
                        onChange: function (event) { const checked = event.target.checked; updateEntries(function (current) { return tavernGuideToggleDraft(current, entry.id, checked); }); } });
                return h("div", { key: entry.id, className: "dsh-tavern-guide-edit-entry" + (entry.enabled === false ? " is-disabled" : "") },
                    h("div", { className: "dsh-tavern-guide-edit-entry-head" },
                        h("span", { className: "dsh-tavern-guide-entry-number" }, "条目 " + (index + 1)),
                        h("label", { className: "dsh-tavern-guide-enable" }, toggle, grouped ? (entry.enabled === false ? "默认不选" : "默认选中") : (entry.enabled === false ? "默认停用" : "默认启用")),
                        h("span", { className: "dsh-tavern-guide-edit-tools" },
                            h("button", { type: "button", className: "dsh-tavern-btn", disabled: busy || index === 0, "aria-label": "上移条目", onClick: function () { updateEntries(function (current) { return tavernGuideSwapDraft(current, index, -1); }); } }, "↑ 上移"),
                            h("button", { type: "button", className: "dsh-tavern-btn", disabled: busy || index === editing.entries.length - 1, "aria-label": "下移条目", onClick: function () { updateEntries(function (current) { return tavernGuideSwapDraft(current, index, 1); }); } }, "↓ 下移"),
                            h("button", { type: "button", className: "dsh-tavern-btn danger", disabled: busy, onClick: function () { updateEntries(function (current) { return tavernGuideRemoveDraft(current, entry.id); }); } }, "删除")
                        )
                    ),
                    h("label", { className: "dsh-tavern-guide-field-label" }, "短标题（可选）",
                        h("input", { type: "text", className: "dsh-tavern-guide-field", value: entry.title, maxLength: 60, disabled: busy,
                            placeholder: "例如：第一人称", onChange: function (event) { const value = event.target.value; updateEntries(function (current) { return current.map(function (item) { return item.id === entry.id ? Object.assign({}, item, { title: value }) : item; }); }); } })),
                    h("label", { className: "dsh-tavern-guide-field-label" }, "单选组（可选）",
                        h("input", { type: "text", className: "dsh-tavern-guide-field", value: entry.group, maxLength: 40, disabled: busy, list: groupListId,
                            placeholder: "填相同组名即互斥，例如：人称", onChange: function (event) { const value = event.target.value; updateEntries(function (current) { return tavernGuideAssignGroup(current, entry.id, value); }); } })),
                    grouped ? h("p", { className: "dsh-tavern-guide-field-hint" }, "单选组：" + entry.group.trim() + "，同组只保留一条选中。") : null,
                    h("div", { className: "dsh-tavern-guide-body-row" },
                        h("span", { className: "dsh-tavern-guide-body-summary" }, expanded ? "正文（" + entry.text.length + "/2000 字）" : "正文已折叠（" + entry.text.length + "/2000 字）"),
                        h("button", { type: "button", className: "dsh-tavern-btn dsh-tavern-guide-body-toggle-button", "aria-expanded": expanded, disabled: busy, onClick: function () { toggleBody(entry.id); } }, expanded ? "收起正文" : "展开正文")
                    ),
                    expanded ? h(React.Fragment, null,
                        h("label", { className: "dsh-tavern-guide-field-label" }, "正文要求",
                            h("textarea", { className: "dsh-tavern-guide-field", rows: 3, value: entry.text, maxLength: 2000, disabled: busy,
                                placeholder: "写一条给模型的要求，例如：正文统一采用第一人称。", onChange: function (event) { const value = event.target.value; updateEntries(function (current) { return current.map(function (item) { return item.id === entry.id ? Object.assign({}, item, { text: value }) : item; }); }); } })),
                        h("span", { className: "dsh-tavern-guide-char-count" }, entry.text.length + "/2000 字")
                    ) : null
                );
            }),
            h("div", { className: "dsh-tavern-guide-actions" },
                h("button", { type: "button", className: "dsh-tavern-btn", disabled: busy || editing.entries.length >= 20, onClick: addDraftEntry }, "添加条目"),
                h("button", { type: "button", className: "dsh-tavern-btn primary", disabled: busy || Boolean(validation), onClick: function () { void saveEditing(); } }, busy ? "保存中…" : "保存方案"),
                h("button", { type: "button", className: "dsh-tavern-btn", disabled: busy, onClick: function () { void discardEditing(); } }, "取消")
            ),
            validation ? h("p", { className: "dsh-tavern-guide-field-hint" }, validation) : null
        );
    }

    function renderItem(item) {
        const count = Number(usage[item.id]) || 0;
        const cardCount = Number(cardUsage[item.id]) || 0;
        const active = item.entries.filter(function (entry) { return entry.enabled !== false; }).length;
        const expanded = Boolean(expandedSchemes[item.id]);
        return h("section", { key: item.id, className: "dsh-tavern-guide-library" },
            h("div", { className: "dsh-tavern-guide-heading" },
                h("h3", null, item.name),
                h("span", { className: "dsh-tavern-guide-library-meta" }, item.entries.length + " 条 · 默认启用 " + active + " 条" + ((cardCount > 0 || count > 0) ? " · " + (cardCount > 0 ? cardCount + " 张卡" : count + " 局") + "使用" : "")),
                h("button", { type: "button", className: "dsh-tavern-guide-scheme-toggle", "aria-expanded": expanded, "aria-label": expanded ? "收起方案" : "展开方案", title: expanded ? "收起方案" : "展开方案", onClick: function () { toggleScheme(item.id); } }, expanded ? "▼" : "▶")
            ),
            expanded ? h(React.Fragment, null,
                h("ul", { className: "dsh-tavern-guide-entries" }, item.entries.map(function (entry, index) {
                    const entryExpanded = Boolean(expandedBodies[entry.id]);
                    return h("li", { key: entry.id, className: "dsh-tavern-guide-entry" + (entry.enabled === false ? " is-disabled" : "") },
                        h("div", { className: "dsh-tavern-guide-entry-header" },
                            h("span", { className: "dsh-tavern-guide-status" }, entry.enabled === false ? "默认停用" : "默认启用"),
                            h("strong", null, String(entry.title || "").trim() || "条目 " + (index + 1)),
                            h("span", { className: "dsh-tavern-guide-entry-count" }, entry.text.length + " 字"),
                            String(entry.group || "").trim() ? h("span", { className: "dsh-tavern-guide-tag" }, "单选组：" + entry.group) : null,
                            h("button", { type: "button", className: "dsh-tavern-guide-disclosure", "aria-expanded": entryExpanded, "aria-label": entryExpanded ? "收起正文" : "展开正文", title: entryExpanded ? "收起正文" : "展开正文", onClick: function () { toggleBody(entry.id); } }, entryExpanded ? "▼" : "▶")
                        ),
                        entryExpanded ? h("p", { className: "dsh-tavern-guide-text" }, entry.text) : null
                    );
                })),
                h("div", { className: "dsh-tavern-guide-actions" },
                    h("button", { type: "button", className: "dsh-tavern-btn primary", disabled: busy || Boolean(editing) || !sessionId, onClick: function () { void loadItem(item); } }, "加载到本局"),
                    h("button", { type: "button", className: "dsh-tavern-btn", disabled: busy || Boolean(editing), onClick: function () { editItem(item); } }, "编辑方案"),
                    h("button", { type: "button", className: "dsh-tavern-btn", disabled: busy || Boolean(editing), title: "创建独立方案；修改副本不会影响原方案", onClick: function () { void duplicateItem(item); } }, "复制方案"),
                    h("button", { type: "button", className: "dsh-tavern-btn danger", disabled: busy || Boolean(editing), onClick: function () { void removeItem(item); } }, "删除方案")
                )
            ) : null
        );
    }

    return h("div", { className: "dsh-tavern-user-profile" },
        h("div", { className: "dsh-tavern-status-head" },
            h("div", { className: "dsh-tavern-status-title" }, "Guide 库"),
            h("div", { className: "dsh-tavern-guide-library-top-actions dsh-tavern-library-head-actions" },
                h("button", { type: "button", className: "dsh-tavern-btn primary", disabled: busy || Boolean(editing), onClick: createDraft }, "新建方案"),
                h("button", { type: "button", className: "dsh-tavern-btn", disabled: busy, onClick: function () { void refresh(); } }, "刷新")
            )
        ),
        h("div", { className: "dsh-tavern-user-profile-body" },
            h("p", { className: "dsh-tavern-settings-desc" }, "开关和单选按角色卡保存，停用的条目不进入提示词。"),
            error ? h("p", { role: "alert", className: "dsh-tavern-guide-error" }, error) : null,
            notice ? h("p", { role: "status", className: "dsh-tavern-guide-notice" }, notice) : null,
            editing
                ? renderLibraryEditor()
                : items === null
                    ? h(PanelLoading, { label: "正在读取 Guide 库…" })
                    : !items.length
                        ? h(EmptyState, { noun: "方案" })
                        : items.map(renderItem)
        )
    );
}
