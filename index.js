// 聊天紀錄自動備份：用酒館內建的 /api/chats/export 匯出，
// 存到酒館伺服器（可自動刪除舊備份）或由瀏覽器下載
const KEY = 'chatAutoBackup';
const DEFAULTS = {
    enabled: true,
    everyUpdates: 10,   // 0 = 關閉
    everyMinutes: 0,    // 0 = 關閉
    countEdits: false,
    skipUnchanged: true,
    format: 'jsonl',    // jsonl | txt | both
    saveTo: 'server',   // server = 存到酒館伺服器（能自動刪舊檔）| download = 瀏覽器下載（無法刪）
    keepLast: 25,       // 每個聊天最多保留幾份，0 = 不限制（只對 server 有效）
};

const ctx = () => SillyTavern.getContext();
const counts = new Map();      // 各聊天累積的更新次數
const lastHashes = new Map();  // 各聊天上次備份內容的指紋
let queue = Promise.resolve(); // 讓備份依序執行
let timerStart = Date.now();
let fileSeq = 0;

function settings() {
    // 必須回傳「同一個」物件：不能每次都 Object.assign 成新物件，
    // 否則面板裡先前拿到的設定物件會變成舊的，之後的修改全都寫不進去
    const all = ctx().extensionSettings;
    if (!all[KEY] || typeof all[KEY] !== 'object') all[KEY] = {};
    for (const [k, v] of Object.entries(DEFAULTS)) {
        if (all[KEY][k] === undefined) all[KEY][k] = v;
    }
    // 各聊天已存到伺服器的備份清單：{ 聊天id: [{ paths: [...], time }] }，舊的在前
    if (!all[KEY].history || typeof all[KEY].history !== 'object') all[KEY].history = {};
    return all[KEY];
}

function currentChat() {
    const c = ctx();
    const file = c.getCurrentChatId();
    const isGroup = !!c.groupId;
    const avatar = c.characters[c.characterId]?.avatar;
    if (!file || (!isGroup && !avatar)) return null;
    const owner = isGroup ? c.groupId : avatar;
    return { file, isGroup, avatar, id: `${owner}/${file}` };
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function waitUntilIdle() {
    while (document.body.dataset.generating) await sleep(1000);
}

function hash(text) {
    let h = 0;
    for (let i = 0; i < text.length; i++) h = (Math.imul(h, 31) + text.charCodeAt(i)) | 0;
    return `${text.length}:${h}`;
}

function timestamp() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function shortId(text) {
    let h = 0;
    for (let i = 0; i < text.length; i++) h = (Math.imul(h, 31) + text.charCodeAt(i)) | 0;
    return (h >>> 0).toString(16).padStart(8, '0');
}

function toBase64(text) {
    const bytes = new TextEncoder().encode(text);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
        bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(bin);
}

// 酒館的檔案上傳只接受英數、底線、減號、點，所以檔名用 ASCII + 聊天 id 的短碼
function serverFileName(target, ext, stamp) {
    const slug = target.file.replace(/[^A-Za-z0-9_-]+/g, '').slice(0, 30);
    // 加流水號，確保同一秒內連續備份也不會撞名
    const seq = String(fileSeq++ % 1000).padStart(3, '0');
    return ['chatbackup', slug, shortId(target.id), `${stamp}${seq}`].filter(Boolean).join('_') + `.${ext}`;
}

async function uploadToServer(name, text) {
    const response = await fetch('/api/files/upload', {
        method: 'POST',
        headers: ctx().getRequestHeaders(),
        body: JSON.stringify({ name, data: toBase64(text) }),
    });
    if (!response.ok) throw new Error(`存到伺服器失敗 (HTTP ${response.status})`);
    return (await response.json()).path;
}

// 檔案已經不在了（404）也算刪除成功
async function deleteFromServer(path) {
    const response = await fetch('/api/files/delete', {
        method: 'POST',
        headers: ctx().getRequestHeaders(),
        body: JSON.stringify({ path }),
    });
    return response.ok || response.status === 404;
}

// 只會刪這個擴充自己記錄過的備份檔，不會動 user/files 裡的其他檔案
async function pruneOld(chatId) {
    const s = settings();
    const list = s.history[chatId];
    if (!list || s.keepLast <= 0) return 0;
    let removed = 0;
    while (list.length > s.keepLast) {
        const oldest = list[0];
        let allGone = true;
        for (const path of oldest.paths) {
            try {
                if (!(await deleteFromServer(path))) allGone = false;
            } catch (error) {
                console.warn('[聊天自動備份] 刪除舊備份失敗', path, error);
                allGone = false;
            }
        }
        if (!allGone) break; // 下次備份時再試
        list.shift();
        removed++;
    }
    if (removed) ctx().saveSettingsDebounced();
    return removed;
}

function download(content, name) {
    const url = URL.createObjectURL(new Blob([content], { type: 'application/octet-stream' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function exportChat(target, format) {
    const response = await fetch('/api/chats/export', {
        method: 'POST',
        headers: ctx().getRequestHeaders(),
        body: JSON.stringify({
            is_group: target.isGroup,
            avatar_url: target.avatar,
            file: `${target.file}.jsonl`,
            exportfilename: `${target.file}.${format}`,
            format,
        }),
    });
    if (!response.ok) throw new Error(`匯出失敗 (HTTP ${response.status})`);
    return (await response.json()).result;
}

async function runBackup(target, { skipUnchanged = false, reason }) {
    await waitUntilIdle();
    // 還停在同一個聊天時，先存檔，確保匯出的是最新內容
    if (currentChat()?.id === target.id) await ctx().saveChat();

    const { format } = settings();
    const formats = format === 'both' ? ['jsonl', 'txt'] : [format];
    const files = [];
    for (const f of formats) files.push([f, await exportChat(target, f)]);

    // jsonl 第一行是中繼資料，比對時略過
    const [firstFormat, first] = files[0];
    const fingerprint = hash(firstFormat === 'jsonl' ? first.slice(first.indexOf('\n') + 1) : first);
    if (skipUnchanged && lastHashes.get(target.id) === fingerprint) return;

    const stamp = timestamp();
    const s = settings();
    let detail = '';
    if (s.saveTo === 'download') {
        const base = target.file.replace(/[\\/:*?"<>|]/g, '_');
        for (const [f, content] of files) download(content, `${base}_備份${stamp}.${f}`);
    } else {
        const paths = [];
        for (const [f, content] of files) paths.push(await uploadToServer(serverFileName(target, f, stamp), content));
        const size = files.reduce((sum, [, content]) => sum + new Blob([content]).size, 0);
        (s.history[target.id] ??= []).push({
            paths, time: Date.now(), size,
            file: target.file, avatar: target.avatar, isGroup: target.isGroup,
        });
        ctx().saveSettingsDebounced();
        const removed = await pruneOld(target.id);
        detail = `，此聊天現有 ${s.history[target.id].length} 份` + (removed ? `，已刪除 ${removed} 份舊的` : '');
    }

    lastHashes.set(target.id, fingerprint);
    $('#cab_status').text(`上次備份：${new Date().toLocaleTimeString()}（${reason}${detail}）`);
    toastr.success(`已備份聊天紀錄（${reason}${detail}）`);
}

function backup(target, options) {
    queue = queue.then(() => runBackup(target, options)).catch((error) => {
        console.error('[聊天自動備份]', error);
        toastr.error(error.message, '聊天自動備份');
    });
}

function showCount() {
    const target = currentChat();
    const s = settings();
    const n = target ? counts.get(target.id) ?? 0 : 0;
    $('#cab_count').text(s.everyUpdates > 0 ? `目前累積：${n} / ${s.everyUpdates}` : '次數備份：關閉');
}

function onUpdate() {
    const s = settings();
    const target = currentChat();
    if (!s.enabled || !target || s.everyUpdates <= 0) return;

    const n = (counts.get(target.id) ?? 0) + 1;
    if (n >= s.everyUpdates) {
        counts.set(target.id, 0);
        // 稍等一下，讓酒館和其他插件處理完這則訊息
        setTimeout(() => backup(target, { reason: `更新 ${n} 次` }), 3000);
    } else {
        counts.set(target.id, n);
    }
    showCount();
}

function onTick() {
    const s = settings();
    if (!s.enabled || s.everyMinutes <= 0) return;
    if (Date.now() - timerStart < s.everyMinutes * 60000) return;
    timerStart = Date.now();
    const target = currentChat();
    if (target) backup(target, { skipUnchanged: s.skipUnchanged, reason: '定時' });
}

// ===== 備份管理視窗：預覽 / 匯入 / 下載 / 刪除 =====
class MissingFileError extends Error {}

let userHandle = null;
async function folderHint() {
    if (!userHandle) {
        try {
            const response = await fetch('/api/users/me', { headers: ctx().getRequestHeaders() });
            if (response.ok) userHandle = (await response.json()).handle;
        } catch { /* 取不到就用佔位字 */ }
    }
    return `data/${userHandle ?? '<你的使用者名稱>'}/user/files/`;
}

async function readServerFile(path) {
    const response = await fetch('/' + path.replace(/^\/+/, ''), { cache: 'no-store', headers: ctx().getRequestHeaders() });
    if (response.status === 404) throw new MissingFileError('找不到備份檔（可能被手動刪除了）');
    if (!response.ok) throw new Error(`讀取備份失敗 (HTTP ${response.status})`);
    return await response.text();
}

function humanSize(bytes) {
    if (!bytes) return '大小不明';
    const units = ['B', 'KB', 'MB', 'GB'];
    let n = bytes, i = 0;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
    return `${n.toFixed(i ? 2 : 0)}${units[i]}`;
}

function characterNameOf(avatar) {
    return ctx().characters.find(c => c.avatar === avatar)?.name ?? avatar ?? '?';
}

// 展平成清單，新的在前；舊版記錄沒有來源欄位時，從 key（擁有者/聊天檔名）推回來
function listBackups() {
    const out = [];
    for (const [chatId, list] of Object.entries(settings().history)) {
        const slash = chatId.indexOf('/');
        const owner = slash >= 0 ? chatId.slice(0, slash) : chatId;
        const file = slash >= 0 ? chatId.slice(slash + 1) : chatId;
        for (const entry of list) {
            out.push({
                chatId, entry,
                file: entry.file ?? file,
                avatar: entry.avatar ?? owner,
                isGroup: entry.isGroup ?? !/\.(png|webp|jpe?g|gif)$/i.test(owner),
            });
        }
    }
    return out.sort((a, b) => b.entry.time - a.entry.time);
}

function removeEntry(chatId, entry) {
    const list = settings().history[chatId];
    if (!list) return;
    const i = list.indexOf(entry);
    if (i >= 0) list.splice(i, 1);
    if (!list.length) delete settings().history[chatId];
    ctx().saveSettingsDebounced();
}

function parseJsonl(text) {
    const lines = text.split('\n').filter(line => line.trim());
    const head = JSON.parse(lines[0]);
    const msgs = [];
    for (const line of lines.slice(1)) {
        try { msgs.push(JSON.parse(line)); } catch { /* 壞掉的行略過 */ }
    }
    return { head, msgs };
}

const jsonlPathOf = (item) => item.entry.paths.find(p => p.endsWith('.jsonl'));
const txtPathOf = (item) => item.entry.paths.find(p => p.endsWith('.txt'));

function messageNode(m, index) {
    const node = $('<div style="border:1px solid var(--SmartThemeBorderColor);border-radius:8px;padding:8px;margin:6px 0"></div>');
    const who = `${m.name ?? ''}${m.is_user ? '（使用者）' : ''}${m.is_system ? '（系統）' : ''}`;
    node.append($('<div style="opacity:.7;font-size:.85em;margin-bottom:4px"></div>').text(`#${index}　${who}　${m.send_date ?? ''}`));
    node.append($('<div style="white-space:pre-wrap;word-break:break-word;max-height:16em;overflow:auto"></div>').text(m.mes ?? ''));
    return node;
}

async function previewBackup(item) {
    const c = ctx();
    const box = $('<div style="text-align:left"></div>');
    const jsonl = jsonlPathOf(item);
    let scrollToEnd = null;

    if (jsonl) {
        const { head, msgs } = parseJsonl(await readServerFile(jsonl));
        const who = [head.character_name, head.user_name].filter(Boolean).join(' / ');
        box.append($('<h3></h3>').text(item.file));
        box.append($('<div style="opacity:.8;margin-bottom:6px"></div>').text(`共 ${msgs.length} 則訊息　${humanSize(item.entry.size)}　${who}`));
        const more = $('<div class="menu_button" style="min-width:max-content;white-space:nowrap;width:auto"></div>');
        const list = $('<div></div>');
        box.append(more, list);
        const STEP = 10;
        let shown = 0;
        const loadMore = () => {
            const end = msgs.length - shown;
            const start = Math.max(0, end - STEP);
            const frag = $('<div></div>');
            for (let i = start; i < end; i++) frag.append(messageNode(msgs[i], i));
            list.prepend(frag.children());
            shown += end - start;
            more.text(`載入更早的 ${Math.min(STEP, start)} 則（還有 ${start} 則）`);
            more.toggle(start > 0);
        };
        more.on('click', loadMore);
        loadMore();
        scrollToEnd = () => list.children().last()[0]?.scrollIntoView();
    } else {
        const text = await readServerFile(txtPathOf(item));
        box.append($('<h3></h3>').text(item.file));
        box.append($('<pre style="white-space:pre-wrap;word-break:break-word"></pre>')
            .text(text.length > 60000 ? `…（只顯示最後 60000 字）\n${text.slice(-60000)}` : text));
    }

    const popup = new c.Popup(box, c.POPUP_TYPE.TEXT, '', {
        wide: true, large: true, allowVerticalScrolling: true, leftAlign: true,
        okButton: '關閉', cancelButton: false,
        onOpen: () => { try { scrollToEnd?.(); } catch { /* 捲動失敗不影響預覽 */ } },
    });
    popup.show();
}

// 匯入成「新聊天」，不會覆蓋任何現有聊天
async function importBackup(item) {
    if (item.isGroup) throw new Error('群組聊天暫不支援直接匯入，請先「下載」，再用酒館的「匯入聊天」');
    const jsonl = jsonlPathOf(item);
    if (!jsonl) throw new Error('這份備份只有 TXT，只能預覽，不能匯入');
    const c = ctx();
    const character = c.characters.find(x => x.avatar === item.avatar);
    if (!character) throw new Error('找不到這份備份所屬的角色卡（可能已刪除）');

    const text = await readServerFile(jsonl);
    const form = new FormData();
    form.append('avatar_url', character.avatar);
    form.append('file_type', 'jsonl');
    form.append('user_name', c.name1 || 'User');
    form.append('character_name', character.name);
    form.append('file', new File([text], 'backup.jsonl', { type: 'application/octet-stream' }));

    const response = await fetch('/api/chats/import', {
        method: 'POST',
        headers: c.getRequestHeaders({ omitContentType: true }),
        body: form,
        cache: 'no-cache',
    });
    if (!response.ok) throw new Error(`匯入失敗 (HTTP ${response.status})`);
    const data = await response.json();
    if (!data.res || data.error) throw new Error('酒館無法識別這個備份檔的格式');
    return data.fileNames ?? [];
}

async function downloadBackup(item) {
    for (const path of item.entry.paths) download(await readServerFile(path), path.split('/').pop());
}

async function deleteBackup(item) {
    for (const path of item.entry.paths) {
        if (!(await deleteFromServer(path))) throw new Error('刪除失敗，檔案還在伺服器上');
    }
    removeEntry(item.chatId, item.entry);
}

async function openManager() {
    const c = ctx();
    const root = $('<div class="cab_manager" style="text-align:left"></div>');
    const list = $('<div></div>');
    const filter = $('<input type="checkbox">').prop('checked', !!currentChat());
    let popup = null;

    const pathLine = $('<div style="opacity:.85;font-size:.9em;margin:4px 0 8px"></div>');
    const copyBtn = $('<span class="menu_button" style="min-width:max-content;white-space:nowrap;width:auto;display:inline-flex;margin-left:8px">複製資料夾路徑</span>');
    folderHint().then((hint) => {
        pathLine.text(`備份存放在酒館資料夾：${hint}`).append(copyBtn);
        copyBtn.on('click', async () => {
            try { await navigator.clipboard.writeText(hint); toastr.success('已複製路徑'); }
            catch { toastr.info(hint); }
        });
    });

    root.append(
        $('<h3></h3>').text('聊天備份管理'),
        pathLine,
        $('<label class="checkbox_label"></label>').append(filter, ' 只顯示目前聊天的備份'),
        list,
    );

    const render = () => {
        list.empty();
        const current = currentChat();
        let items = listBackups();
        if (filter.prop('checked') && current) items = items.filter(i => i.chatId === current.id);
        if (!items.length) {
            list.append($('<div style="opacity:.7;padding:12px"></div>')
                .text('這裡還沒有備份。只有「存放位置＝酒館伺服器」的備份才會列在這裡。'));
            return;
        }
        for (const item of items) list.append(row(item));
    };

    const guarded = async (item, fn) => {
        try {
            await fn();
        } catch (error) {
            if (error instanceof MissingFileError) {
                removeEntry(item.chatId, item.entry);
                toastr.warning('找不到這份備份檔，已從清單移除');
                render();
            } else {
                console.error('[聊天自動備份]', error);
                toastr.error(error.message, '聊天自動備份');
            }
        }
    };

    const confirmText = (text) => c.callGenericPopup($('<div></div>').text(text), c.POPUP_TYPE.CONFIRM);

    const row = (item) => {
        const { entry } = item;
        const formats = entry.paths.map(p => p.split('.').pop().toUpperCase()).join('+');
        const owner = item.isGroup ? '群組聊天' : characterNameOf(item.avatar);
        const left = $('<div style="flex:1;min-width:0"></div>').append(
            $('<div style="word-break:break-all"></div>').text(item.file),
            $('<div style="opacity:.7;font-size:.85em"></div>')
                .text(`${owner}　${new Date(entry.time).toLocaleString()}　${humanSize(entry.size)}　${formats}`),
        );
        const icon = (cls, tip, action) => $(`<i class="fa-solid ${cls} interactable" tabindex="0" title="${tip}" style="cursor:pointer;padding:6px 8px"></i>`)
            .on('click', () => guarded(item, () => action(item)));

        const actions = $('<div style="display:flex;flex:none"></div>').append(
            icon('fa-eye', '預覽內容', previewBackup),
            icon('fa-clock-rotate-left', '匯入為新聊天', async () => {
                const ok = await confirmText(`把這份備份匯入為「${owner}」的一個新聊天？（不會覆蓋現有聊天）`);
                if (!ok) return;
                const names = await importBackup(item);
                const chatName = (names[0] ?? '').replace(/\.jsonl$/, '');
                const now = ctx();
                const sameCharacter = now.characters[now.characterId]?.avatar === item.avatar;
                if (chatName && sameCharacter) {
                    const open = await confirmText(`已匯入為新聊天「${chatName}」。要現在切換過去嗎？`);
                    if (open) {
                        await popup?.completeAffirmative();
                        await now.openCharacterChat(chatName);
                        return;
                    }
                }
                toastr.success(`已匯入為新聊天：${chatName || '（請到聊天記錄查看）'}`);
            }),
            icon('fa-download', '下載到電腦', downloadBackup),
            icon('fa-trash', '刪除這份備份', async () => {
                const ok = await confirmText('確定要刪除這份備份？刪除後無法復原。');
                if (!ok) return;
                await deleteBackup(item);
                render();
            }),
        );
        return $('<div style="display:flex;align-items:center;gap:8px;padding:6px 8px;border-bottom:1px solid var(--SmartThemeBorderColor)"></div>')
            .append(left, actions);
    };

    filter.on('change', render);
    render();

    popup = new c.Popup(root, c.POPUP_TYPE.TEXT, '', {
        wide: true, large: true, allowVerticalScrolling: true, leftAlign: true,
        okButton: '關閉', cancelButton: false,
    });
    popup.show();
}

function buildPanel() {
    $('#extensions_settings2').append(`
    <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
            <b>聊天紀錄自動備份</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
            <label class="checkbox_label"><input id="cab_enabled" type="checkbox"> 啟用自動備份</label>
            <label for="cab_everyUpdates">正文每更新幾次備份（0 = 關閉）</label>
            <input id="cab_everyUpdates" class="text_pole" type="number" min="0" step="1">
            <label class="checkbox_label"><input id="cab_countEdits" type="checkbox"> 手動編輯訊息也算一次</label>
            <label for="cab_everyMinutes">每幾分鐘備份一次（0 = 關閉）</label>
            <input id="cab_everyMinutes" class="text_pole" type="number" min="0" step="1">
            <label class="checkbox_label"><input id="cab_skipUnchanged" type="checkbox"> 定時備份：內容沒變就跳過</label>
            <label for="cab_format">匯出格式</label>
            <select id="cab_format" class="text_pole">
                <option value="jsonl">JSONL（完整，可匯回酒館）</option>
                <option value="txt">TXT（純文字，方便閱讀）</option>
                <option value="both">兩種都要</option>
            </select>
            <label for="cab_saveTo">備份存放位置</label>
            <select id="cab_saveTo" class="text_pole">
                <option value="server">酒館伺服器（可自動刪除舊備份）</option>
                <option value="download">瀏覽器下載（無法自動刪除）</option>
            </select>
            <label for="cab_keepLast">每個聊天最多保留幾份（0 = 不限制，僅伺服器模式）</label>
            <input id="cab_keepLast" class="text_pole" type="number" min="0" step="1">
            <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px">
                <div id="cab_now" class="menu_button" style="flex:1 1 auto;min-width:max-content;white-space:nowrap;width:auto;writing-mode:horizontal-tb">立即備份</div>
                <div id="cab_manage" class="menu_button" style="flex:1 1 auto;min-width:max-content;white-space:nowrap;width:auto;writing-mode:horizontal-tb">管理備份（預覽／匯入）</div>
            </div>
            <small id="cab_count"></small><br>
            <small id="cab_status"></small>
        </div>
    </div>`);

    for (const key of Object.keys(DEFAULTS)) {
        const el = $(`#cab_${key}`);
        const isCheck = el.attr('type') === 'checkbox';
        if (isCheck) el.prop('checked', settings()[key]);
        else el.val(settings()[key]);

        // input：打字當下就套用，不必等輸入框失去焦點
        el.on('input change', (event) => {
            const s = settings();
            if (isCheck) s[key] = el.prop('checked');
            else if (el.attr('type') === 'number') {
                s[key] = Math.max(0, Math.floor(Number(el.val()) || 0));
                // 離開輸入框時才整理顯示的數字，避免打字中途被改掉
                if (event.type === 'change') el.val(s[key]);
            } else s[key] = el.val();
            if (key === 'everyMinutes' || key === 'enabled') timerStart = Date.now();
            ctx().saveSettingsDebounced();
            showCount();
        });
    }

    $('#cab_manage').on('click', () => {
        openManager().catch((error) => {
            console.error('[聊天自動備份]', error);
            toastr.error(error.message, '聊天自動備份');
        });
    });

    $('#cab_now').on('click', () => {
        const target = currentChat();
        if (target) backup(target, { reason: '手動' });
        else toastr.warning('請先開啟一個聊天');
    });
    showCount();
}

jQuery(() => {
    const { eventSource, eventTypes } = ctx();
    buildPanel();

    eventSource.on(eventTypes.MESSAGE_RECEIVED, (_id, type) => {
        if (type !== 'first_message') onUpdate();
    });
    eventSource.on(eventTypes.MESSAGE_EDITED, () => {
        if (settings().countEdits) onUpdate();
    });
    eventSource.on(eventTypes.CHAT_CHANGED, () => {
        timerStart = Date.now();
        showCount();
    });

    setInterval(onTick, 10000);
});
