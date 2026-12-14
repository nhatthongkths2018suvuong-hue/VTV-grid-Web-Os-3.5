/* VTV Grid cho LG webOS 3.5 (Chromium 38): chỉ dùng ES5, không thư viện.
 * Cơ chế giống bản Android: danh sách kênh lấy từ file .txt trên Google Drive, "API" (POST JSON) do dịch vụ JS chạy nền
 * của app gọi (tương đương lớp Java Api.java), có nút đổi trình phát và đổi chất lượng.
 * Giao diện lưới + màu ô neon ngẫu nhiên giống bản Tizen. */
(function () {
  'use strict';

  var CFG = window.CONFIG || {};
  var SVC = 'com.vtvgrid.tv.service';
  var API = CFG.API_URL || 'https://api.vtvdigital.org/live-channel/v21.0/playback/source';
  var LIST_URL = CFG.LIST_URL || '';
  var COLS = 5, CELL_REM = 14, GRID_TOP_REM = 1;
  var SYNC_OK_MS = 30 * 60 * 1000, SYNC_MIN_GAP = 10 * 60 * 1000;
  var MASTER_WAIT = 6000, MAX_VARIANTS = 12;

  var QUALS = ['auto', 'best', '1080', '720', '480', '360'];
  var QNAME = { auto: 'Tự động', best: 'Cao nhất', '1080': '1080p', '720': '720p', '480': '480p', '360': '360p' };
  // Trình phát: 'tv' = bộ phát có sẵn của TV nối thẳng; 'svc' = nhờ dịch vụ của app tải hộ rồi đưa cho bộ phát qua 127.0.0.1
  var PNAME = { tv: 'Gốc của TV', svc: 'Qua dịch vụ' };

  // ---------- Tiện ích ----------
  function $(id) { return document.getElementById(id); }
  var mem = {};
  function lsGet(k) { try { var v = window.localStorage.getItem(k); return v === null ? (mem[k] || null) : v; } catch (e) { return mem[k] || null; } }
  function lsSet(k, v) { mem[k] = v; try { window.localStorage.setItem(k, v); } catch (e) {} }
  function now() { return new Date().getTime(); }
  function trim(s) { return String(s).replace(/^\s+|\s+$/g, ''); }

  var gridEl = $('grid'), inner = $('gridInner'), video = $('video'), statEl = $('stat'), emptyEl = $('empty'), emptyTxt = $('emptyTxt');
  var rem = 10;

  // ---------- Trạng thái ----------
  var channels = [], lastText = '', pendingText = null;
  var sel = 0, playing = false, playIdx = -1, playToken = 0, srcToken = 0, lastPlayAt = 0, lastBackAt = 0;
  var osdTimer = 0, msgTimer = 0, dogTimer = 0, statTimer = 0;
  var ctlFocus = -1;
  var ctlBtns = [$('bPrev'), $('bList'), $('bNext'), $('bPlayer'), $('bQual')];
  var plPref = lsGet('vtv_pl') === 'svc' ? 'svc' : 'tv';
  var qPref = lsGet('vtv_q') || 'auto';
  if (!QNAME[qPref]) qPref = 'auto';
  var curMode = 'tv', curRes = '', curSrc = '', curType = '', qIdx = -1, srcLive = false, ready = false, keepB = null, pingTimer = 0;
  var masterCache = {}, svcOk = null, resumeOnShow = false;

  function uuid() {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = Math.random() * 16 | 0;
      return (c === 'x' ? r : (r & 3 | 8)).toString(16);
    });
  }
  var deviceId = lsGet('vtv_device_id');
  if (!deviceId) { deviceId = uuid(); lsSet('vtv_device_id', deviceId); }
  var nameCache = {};
  try { nameCache = JSON.parse(lsGet('vtv_names') || '{}') || {}; } catch (e) { nameCache = {}; }

  // ---------- Cầu nối tới dịch vụ JS (Luna) ----------
  var bridges = [];
  function luna(method, params, cb, timeoutMs) {
    var done = false, b, tm;
    function fin(r) {
      if (done) return; done = true; clearTimeout(tm);
      try { b.cancel(); } catch (e) {}
      var i = bridges.indexOf(b); if (i >= 0) bridges.splice(i, 1);
      cb(r);
    }
    try {
      b = new PalmServiceBridge();
      bridges.push(b);
      b.onservicecallback = function (m) {
        var r;
        try { r = JSON.parse(m); } catch (e) { r = { returnValue: false, errorText: 'bad json' }; }
        fin(r);
      };
      tm = setTimeout(function () { fin({ returnValue: false, errorText: 'timeout' }); }, timeoutMs || 40000);
      b.call('luna://' + SVC + '/' + method, JSON.stringify(params));
    } catch (e) {
      fin({ returnValue: false, errorText: 'no bridge' });
    }
  }

  function startKeep() {
    if (keepB) return;
    try {
      keepB = new PalmServiceBridge();
      keepB.onservicecallback = function () {};
      keepB.call('luna://' + SVC + '/keep', JSON.stringify({ subscribe: true }));
    } catch (e) { keepB = null; }
    clearInterval(pingTimer);
    pingTimer = setInterval(function () { if (curMode === 'svc' && playing) luna('ping', {}, function () {}, 8000); }, 20000);
  }
  function stopKeep() {
    clearInterval(pingTimer);
    if (keepB) { try { keepB.cancel(); } catch (e) {} keepB = null; }
  }

  function xhrGet(url, cb) {
    var x = new XMLHttpRequest(), done = false;
    function fin(t, e) { if (done) return; done = true; cb(t, e); }
    try {
      x.open('GET', url, true);
      x.timeout = 15000;
      x.onload = function () { if (x.status === 200) fin(x.responseText, ''); else fin(null, 'HTTP ' + x.status); };
      x.onerror = function () { fin(null, 'không tải được (mạng/CORS)'); };
      x.ontimeout = function () { fin(null, 'quá thời gian chờ'); };
      x.send();
    } catch (e) { fin(null, 'lỗi XHR'); }
  }

  // cb(text|null, err, direct, finalUrl)
  function fetchText(url, cb) {
    function viaXhr() { xhrGet(url, function (t, e) { cb(t, e, false, url); }); }
    if (svcOk === false) return viaXhr();
    luna('fetch', { url: url }, function (r) {
      if (r && r.returnValue) { svcOk = true; return cb(r.text || '', '', !!r.direct, r.url || url); }
      if (r && r.err !== undefined) { svcOk = true; return cb(null, r.err, false, url); }
      svcOk = false; viaXhr();
    });
  }

  // ---------- Phân tích file danh sách ----------
  var RE_VTVGO = /vtvgo\.vn\/channel\/([A-Za-z0-9_-]+)/i;

  function cleanName(s, keepAny) {
    s = (s || '').replace(/[\[\]\(\)]/g, ' ').replace(/[|,;:\-–—]+\s*$/, '').replace(/^\s*[|,;:\-–—]+/, '');
    s = trim(s);
    if (!keepAny && /vtv\s*go|vtvgo|trực tiếp/i.test(s)) return null;   // tiêu đề trang, không phải tên kênh
    return s || null;
  }

  function parse(text) {
    var out = [], lines = text.replace(/\r/g, '').split('\n'), pendingName = null, i, l, c, m, url, name, g, ch;
    for (i = 0; i < lines.length; i++) {
      l = trim(lines[i].replace(/^\uFEFF/, ''));
      if (!l || l.charAt(0) === ';') continue;
      if (l.indexOf('#EXTINF') === 0) {
        c = l.lastIndexOf(',');
        pendingName = c >= 0 ? cleanName(l.substring(c + 1)) : null;
        continue;
      }
      if (l.charAt(0) === '#') continue;
      m = /https?:\/\/[^\s)\]"']+/i.exec(l);
      if (!m) continue;
      url = m[0];
      g = RE_VTVGO.exec(url);
      name = cleanName(l.substring(0, m.index), !g) || pendingName;
      pendingName = null;
      ch = { name: name, url: url, vtvgoId: g ? g[1] : null };
      if (!ch.name) {
        ch.name = (ch.vtvgoId && nameCache[ch.vtvgoId]) || (ch.vtvgoId ? 'Kênh ' + ch.vtvgoId : 'Kênh ' + (out.length + 1));
        ch.autoName = !!ch.vtvgoId && !nameCache[ch.vtvgoId];
      }
      out.push(ch);
    }
    return out;
  }

  function looksLikeList(t) {
    if (!t) return false;
    var head = t.substring(0, 1500).toLowerCase();
    if (head.indexOf('<html') >= 0 || head.indexOf('<!doctype') >= 0 || head.indexOf('<head') >= 0) return false;
    return t.toLowerCase().indexOf('http') >= 0;
  }

  // ---------- Tải danh sách từ Google Drive (giống ChannelSync.java) ----------
  function sourceCandidates(s) {
    var m, gh = /^https?:\/\/(?:www\.)?github\.com\/([^\/?#]+)\/([^\/?#]+)\/(?:blob|raw)\/(.+?)(?:[?#].*)?$/i.exec(s);
    if (gh) return ['https://raw.githubusercontent.com/' + gh[1] + '/' + gh[2] + '/' + gh[3]];
    m = /\/file\/d\/([A-Za-z0-9_-]+)/.exec(s) || /[?&]id=([A-Za-z0-9_-]+)/.exec(s) || (/^[A-Za-z0-9_-]{20,}$/.test(s) ? [0, s] : null);
    if (m && (s.indexOf('google.com') >= 0 || s === m[1])) {
      return ['https://drive.usercontent.google.com/download?id=' + m[1] + '&export=download&confirm=t',
              'https://drive.google.com/uc?export=download&id=' + m[1]];
    }
    return [s];
  }

  var syncing = false, syncFails = 0, lastOkSync = 0, syncTimer = 0;

  function setStat(t, ms) {
    statEl.textContent = t || '';
    clearTimeout(statTimer);
    if (t && ms) statTimer = setTimeout(function () { statEl.textContent = ''; }, ms);
  }

  function syncList(manual) {
    if (!LIST_URL || syncing) return;
    if (!manual && lastOkSync && now() - lastOkSync < SYNC_MIN_GAP) return;
    syncing = true;
    if (manual) setStat('Đang cập nhật danh sách...', 0);
    var cands = sourceCandidates(LIST_URL), k = 0;
    (function next() {
      if (k >= cands.length) return finish(null);
      fetchText(cands[k++], function (t) { if (t && looksLikeList(t)) finish(t); else next(); });
    })();
    function finish(text) {
      syncing = false;
      clearTimeout(syncTimer);
      if (text !== null) {
        syncFails = 0; lastOkSync = now();
        syncTimer = setTimeout(function () { syncList(false); }, SYNC_OK_MS);
        text = text.replace(/^\uFEFF/, '');
        if (text !== lastText) {
          lsSet('vtv_list', text);
          if (playing) pendingText = text; else applyList(text);   // đang xem thì chờ, tránh lệch số kênh
          setStat('Đã cập nhật danh sách', 4000);
        } else setStat(manual ? 'Danh sách đã là bản mới nhất' : '', 3000);
      } else {
        syncFails++;
        syncTimer = setTimeout(function () { syncList(false); }, Math.min(30000, 5000 << Math.min(syncFails - 1, 3)));
        setStat(manual ? 'Không tải được, dùng danh sách đã lưu' : (channels.length ? '' : 'Không tải được danh sách'), manual ? 4000 : 0);
      }
    }
  }

  function applyList(text) {
    var list = parse(text);
    if (!list.length) return;
    var selUrl = channels[sel] ? channels[sel].url : null, i;
    lastText = text; pendingText = null;
    channels = list;
    sel = 0;
    if (selUrl) for (i = 0; i < list.length; i++) if (list[i].url === selUrl) { sel = i; break; }
    render();
    resolveNames();
  }

  // ---------- "API" (tương đương Api.java): POST JSON qua dịch vụ JS, dự phòng XHR ----------
  function apiBody(id) { return JSON.stringify({ channelId: String(id), platform: 'webPC', deviceId: deviceId }); }

  function parseSources(status, text) {
    if (status !== 200) return { err: 'API trả về mã ' + status };
    var j, urls = [], modes, a, b, c, ms, s, src;
    try { j = JSON.parse(text); } catch (e) { return { err: 'Phản hồi API không đọc được' }; }
    modes = (j && j.data && j.data.sourceModes) || [];
    for (a = 0; a < modes.length; a++) {
      ms = modes[a].multiSource || [];
      for (b = 0; b < ms.length; b++) {
        s = ms[b];
        if (s.drmTypeID && s.drmTypeID !== 'none') continue;
        if (s.manifestType && s.manifestType !== 'hls') continue;
        src = s.sources || [];
        for (c = 0; c < src.length; c++) if (src[c].url && urls.indexOf(src[c].url) < 0) urls.push(src[c].url);
      }
    }
    if (!urls.length) return { err: 'API không trả về nguồn phát nào cho kênh này' };
    return { data: { sources: urls, name: (j.data && j.data.channelName) || null } };
  }

  function xhrApi(id, cb) {
    var x = new XMLHttpRequest(), done = false;
    function fin(st, tx, er) { if (!done) { done = true; cb(st, tx, er); } }
    try {
      x.open('POST', API, true);
      x.setRequestHeader('Content-Type', 'application/json');
      x.timeout = 12000;
      x.ontimeout = function () { fin(0, '', 'quá thời gian chờ'); };
      x.onerror = function () { fin(0, '', 'không gọi được (mạng hoặc bị chặn)'); };
      x.onreadystatechange = function () { if (x.readyState === 4) fin(x.status, x.responseText, x.status ? '' : 'không nhận được phản hồi'); };
      x.send(apiBody(id));
    } catch (e) { fin(0, '', 'lỗi ' + e); }
  }

  function svcApi(id, cb) {
    luna('api', { url: API, body: apiBody(id) }, function (r) {
      if (r && r.returnValue) { svcOk = true; cb(r.status || 0, r.text || '', r.err || ''); }
      else { svcOk = false; cb(-1, '', 'dịch vụ không phản hồi'); }
    }, 25000);
  }

  // cb(err, {sources:[...], name})
  function fetchSources(id, cb) {
    var done = false;
    function finish(err, data) { if (!done) { done = true; cb(err, data); } }
    function viaXhr(prevErr) {
      xhrApi(id, function (st, tx, er) {
        var r = st > 0 ? parseSources(st, tx) : { err: 'WebView: ' + er };
        if (r.data) finish(null, r.data); else finish((prevErr ? prevErr + ' | ' : '') + r.err);
      });
    }
    if (svcOk === false) return viaXhr('');
    svcApi(id, function (st, tx, er) {
      var r = st > 0 ? parseSources(st, tx) : { err: 'Dịch vụ: ' + er };
      if (r.data) return finish(null, r.data);
      viaXhr(r.err);
    });
  }

  // ---------- Lưới kênh ----------
  var HUES = [0, 20, 45, 60, 95, 130, 160, 185, 205, 225, 265, 290, 320, 345];
  function hueDist(a, b) { var d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; }

  // Màu viền neon ngẫu nhiên cho từng ô mỗi lần mở app. Ô kề nhau (trái, phải, trên, dưới và 4 ô chéo) luôn khác màu.
  function pickHues(n) {
    var out = [], i, k, j, col, nb, minGap, pool, ok;
    for (i = 0; i < n; i++) {
      col = i % COLS; nb = [];
      if (col > 0) nb.push(out[i - 1]);
      if (i >= COLS) {
        nb.push(out[i - COLS]);
        if (col > 0) nb.push(out[i - COLS - 1]);
        if (col < COLS - 1) nb.push(out[i - COLS + 1]);
      }
      minGap = 40; pool = [];
      while (!pool.length && minGap >= 0) {
        for (k = 0; k < HUES.length; k++) {
          ok = true;
          for (j = 0; j < nb.length; j++) if (hueDist(HUES[k], nb[j]) <= minGap) { ok = false; break; }
          if (ok) pool.push(HUES[k]);
        }
        minGap -= 20;
      }
      out.push(pool[Math.floor(Math.random() * pool.length)]);
    }
    return out;
  }

  var cellEls = [], cellSpans = [], cellCol = [], cellGlow = [], shownSel = -1, shownTop = null;

  function label(i) { return (i + 1) + '. ' + channels[i].name; }
  function setLabel(i) { if (cellSpans[i]) { cellSpans[i].textContent = label(i); paintCell(i, i === shownSel); } }

  function paintCell(i, on) {
    var d = cellEls[i], st, c = cellCol[i], g = cellGlow[i];
    if (!d) return;
    st = d.style;
    if (on) {
      d.className = 'cell sel' + (channels[i].name.length > 14 ? ' sm' : '');
      st.borderColor = '#fff'; st.backgroundColor = c; st.color = '#05070d';
      st.boxShadow = '0 0 ' + (2.8 * rem) + 'px ' + c + ',0 0 ' + (0.8 * rem) + 'px #fff';
    } else {
      d.className = 'cell' + (channels[i].name.length > 14 ? ' sm' : '');
      st.borderColor = c; st.backgroundColor = '#0d111c'; st.color = '#fff';
      st.boxShadow = '0 0 ' + rem + 'px ' + g + ',inset 0 0 ' + (1.4 * rem) + 'px ' + g;
    }
  }

  function render() {
    var hues = pickHues(channels.length), frag = document.createDocumentFragment(), i, d, s, h;
    while (inner.firstChild) inner.removeChild(inner.firstChild);
    cellEls = []; cellSpans = []; cellCol = []; cellGlow = []; shownSel = -1; shownTop = null;
    emptyEl.style.display = channels.length ? 'none' : 'block';
    gridEl.style.display = channels.length ? 'block' : 'none';
    for (i = 0; i < channels.length; i++) {
      h = hues[i];
      cellCol.push('hsl(' + h + ',100%,60%)');
      cellGlow.push('hsla(' + h + ',100%,60%,0.30)');
      d = document.createElement('div');
      s = document.createElement('span');
      s.textContent = label(i);
      d.appendChild(s);
      d._i = i;
      frag.appendChild(d);
      cellSpans.push(s); cellEls.push(d);
      paintCell(i, false);
    }
    inner.appendChild(frag);
    if (sel >= channels.length) sel = Math.max(0, channels.length - 1);
    scrollToSel();
  }

  // Chỉ vẽ lại ô cũ/mới; chỉ cuộn khi hàng đầu thay đổi. Cuộn bằng transform (nhẹ hơn đổi top trên TV yếu)
  function scrollToSel() {
    if (shownSel !== sel) {
      if (shownSel >= 0 && cellEls[shownSel]) paintCell(shownSel, false);
      if (cellEls[sel]) paintCell(sel, true);
      shownSel = sel;
    }
    var row = Math.floor(sel / COLS), firstRow = Math.max(0, row - 3);
    var top = Math.round((GRID_TOP_REM - firstRow * CELL_REM) * rem);
    if (top !== shownTop) {
      var t = 'translate3d(0,' + top + 'px,0)';
      inner.style.webkitTransform = t; inner.style.transform = t;
      shownTop = top;
    }
  }

  function move(d) {
    if (!channels.length) return;
    var n = sel + d;
    if (n < 0 || n >= channels.length) return;
    sel = n;
    scrollToSel();
  }

  function layout() {
    var w = window.innerWidth || document.documentElement.clientWidth || 1920;
    rem = w / 192;
    document.documentElement.style.fontSize = rem + 'px';
    if (channels.length) render();   // đổi kích thước: vẽ lại để tính lại bóng/vị trí theo rem mới
  }

  // Lấy tên kênh thật cho các link không đặt tên (lần lượt, chạy nền)
  function resolveNames() {
    var q = [], i, fails = 0, ids = {};
    for (i = 0; i < channels.length; i++) if (channels[i].autoName) q.push(channels[i]);
    (function step() {
      if (!q.length) return;
      if (playing) { setTimeout(step, 2000); return; }
      var ch = q.shift(), idx = channels.indexOf(ch);
      if (idx < 0 || ids[ch.vtvgoId]) return step();
      ids[ch.vtvgoId] = 1;
      fetchSources(ch.vtvgoId, function (err, data) {
        if (err) { if (++fails >= 3) return; } else fails = 0;
        if (!err && data && data.name) {
          ch.name = data.name; ch.autoName = false;
          nameCache[ch.vtvgoId] = data.name;
          lsSet('vtv_names', JSON.stringify(nameCache));
          var k = channels.indexOf(ch); if (k >= 0) setLabel(k);
        }
        setTimeout(step, 150);
      });
    })();
  }

  // ---------- Thông báo / OSD ----------
  function showMsg(t, ms) {
    $('msg').textContent = t || '';
    clearTimeout(msgTimer);
    if (t && ms) msgTimer = setTimeout(function () { $('msg').textContent = ''; }, ms);
  }

  function playerName() { return PNAME[plPref]; }
  function updateCtlLabels() {
    $('bPlayer').textContent = 'Trình phát: ' + playerName();
    $('bQual').textContent = 'Chất lượng: ' + QNAME[qPref];
  }
  function paintCtl() { for (var i = 0; i < ctlBtns.length; i++) ctlBtns[i].className = (i === ctlFocus ? 'sel' : ''); }
  function ctlVisible() { return $('ctl').style.display === 'block'; }
  function osdText() {
    var ch = channels[playIdx];
    return (playIdx + 1) + '. ' + (ch ? ch.name : '') + '   ' + playerName() + (curRes ? '  ' + curRes : '') + '   (OK: về danh sách)';
  }
  function refreshOsdText() { if (playing && playIdx >= 0 && $('osd').style.display === 'block') $('osd').textContent = osdText(); }
  function showOsd() {
    var o = $('osd');
    o.textContent = osdText(); o.style.display = 'block';
    clearTimeout(osdTimer);
    updateCtlLabels(); paintCtl();
    $('ctl').style.display = 'block';
    osdTimer = setTimeout(hideOsd, ctlFocus >= 0 ? 6000 : 3500);
  }
  function hideOsd() {
    ctlFocus = -1; paintCtl();
    $('osd').style.display = 'none'; $('ctl').style.display = 'none';
  }
  function ctlMove(d) {
    if (!ctlVisible() || ctlFocus < 0) ctlFocus = 3;
    else ctlFocus = Math.max(0, Math.min(ctlBtns.length - 1, ctlFocus + d));
    showOsd();
  }
  function ctlActivate(i) {
    if (i === 0) zap(-1);
    else if (i === 1) stop();
    else if (i === 2) zap(1);
    else if (i === 3) togglePlayer();
    else cycleQuality();
    if (playing) showOsd();
  }

  // ---------- Chất lượng (HLS nhiều mức) ----------
  function qKey(x) { return x.h > 0 ? x.h : (x.bw > 0 ? Math.round(x.bw / 3500) : 0); }   // không ghi độ phân giải: ước lượng theo băng thông
  function qTarget() { return qPref === 'best' ? 2147483647 : (parseInt(qPref, 10) || 0); }
  function attr(line, name) {
    var m = new RegExp('(?:^|[:,])' + name + '=("([^"]*)"|[^,]*)', 'i').exec(line);
    return m ? (m[2] !== undefined ? m[2] : m[1]) : null;
  }
  function absUrl(base, rel) {
    if (/^https?:\/\//i.test(rel)) return rel;
    var m = /^(https?:)\/\/([^\/?#]+)([^?#]*)/i.exec(base);
    if (!m) return rel;
    if (rel.indexOf('//') === 0) return m[1] + rel;
    if (rel.charAt(0) === '/') return m[1] + '//' + m[2] + rel;
    return m[1] + '//' + m[2] + m[3].replace(/[^\/]*$/, '') + rel;
  }
  function parseMaster(text, base) {
    var out = { vars: [], extAudio: false };
    if (text.indexOf('#EXT-X-STREAM-INF') < 0) return out;
    var ls = text.split(/\r?\n/), i, j, ln, nx, uri, bw, rs, h, key, x, byKey = {}, k;
    for (i = 0; i < ls.length; i++) {
      ln = trim(ls[i]);
      if (/^#EXT-X-MEDIA:/i.test(ln) && /TYPE=AUDIO/i.test(ln) && /URI="/i.test(ln)) out.extAudio = true;
      if (!/^#EXT-X-STREAM-INF:/i.test(ln)) continue;
      uri = null;
      for (j = i + 1; j < ls.length; j++) { nx = trim(ls[j]); if (!nx || nx.charAt(0) === '#') continue; uri = nx; break; }
      if (!uri) continue;
      bw = parseInt(attr(ln, 'BANDWIDTH') || attr(ln, 'AVERAGE-BANDWIDTH') || '0', 10) || 0;
      rs = /(\d+)x(\d+)/i.exec(attr(ln, 'RESOLUTION') || ''); h = rs ? parseInt(rs[2], 10) : 0;
      key = h > 0 ? 'h' + h : 'b' + bw;
      x = { h: h, bw: bw, url: absUrl(base, uri) };
      if (!byKey[key] || bw > byKey[key].bw) byKey[key] = x;
    }
    for (k in byKey) if (byKey.hasOwnProperty(k)) out.vars.push(byKey[k]);
    out.vars.sort(function (a, b) { return qKey(b) - qKey(a); });
    if (out.vars.length > MAX_VARIANTS) out.vars = out.vars.slice(0, MAX_VARIANTS);
    return out;
  }
  // Luồng cao nhất không vượt mức chọn; không có luồng nào thấp hơn thì lấy luồng thấp nhất
  function pickVariant(vars, target) {
    var best = -1, bestKey = -1, lowest = -1, lowKey = 2147483647, i, k;
    for (i = 0; i < vars.length; i++) {
      k = qKey(vars[i]);
      if (k < lowKey) { lowKey = k; lowest = i; }
      if (k <= target && (best < 0 || k > bestKey || (k === bestKey && vars[i].bw > vars[best].bw))) { best = i; bestKey = k; }
    }
    return best >= 0 ? best : lowest;
  }
  function loadMaster(url, cb) {
    if (masterCache[url]) return cb(masterCache[url]);
    var none = { vars: [], extAudio: false };
    fetchText(url, function (t, err, direct, finalUrl) {
      var r = (t && !direct && /^\s*#EXTM3U/.test(t)) ? parseMaster(t, finalUrl || url) : none;
      if (t !== null) masterCache[url] = r;
      cb(r);
    });
  }

  function cycleQuality() {
    qPref = QUALS[(QUALS.indexOf(qPref) + 1) % QUALS.length];
    lsSet('vtv_q', qPref);
    updateCtlLabels();
    if (!playing || playIdx < 0) return;
    var token = srcToken, url = curSrc;
    if (curMode === 'tv' && curType === 'application/x-mpegURL') {
      showMsg('Chất lượng: ' + QNAME[qPref] + '...', 0);
      loadMaster(url, function (m) {
        if (token !== srcToken || !playing) return;
        if (m.vars.length < 2) { showMsg('Kênh này chỉ có 1 mức chất lượng', 2500); return; }
        if (m.extAudio) { showMsg('Kênh này không đổi được chất lượng', 2500); return; }
        var want = qPref === 'auto' ? -1 : pickVariant(m.vars, qTarget());
        if (want === qIdx) { showMsg('Chất lượng: ' + QNAME[qPref], 2000); return; }
        restartCurrent();
      });
    } else {
      showMsg('Chất lượng: ' + QNAME[qPref] + '...', 0);
      restartCurrent();
    }
  }

  function togglePlayer() {
    plPref = plPref === 'tv' ? 'svc' : 'tv';
    lsSet('vtv_pl', plPref);
    var ch = channels[playIdx];
    if (ch) ch.altTried = false;
    curRes = '';
    updateCtlLabels();
    showMsg('Đổi sang trình phát: ' + playerName() + '...', 0);
    restartCurrent();
  }

  // ---------- Phát ----------
  function guessType(url) {
    var p = url.toLowerCase().split('?')[0];
    if (/\.m3u8?$/.test(p)) return 'application/x-mpegURL';
    if (/\.mp4$/.test(p)) return 'video/mp4';
    if (/\.ts$/.test(p)) return 'video/mp2t';
    if (/\/(rtp|udp)\/[^\/]+$/.test(p)) return 'video/mp2t';
    return '';
  }
  function resolveType(url, cb) {
    var t = guessType(url);
    if (t || svcOk === false) return cb(url, t || 'application/x-mpegURL');
    luna('resolve', { url: url }, function (r) {
      if (r && r.returnValue) { svcOk = true; cb(r.url || url, r.hls ? 'application/x-mpegURL' : (r.ts ? 'video/mp2t' : (guessType(r.url || url) || ''))); }
      else cb(url, 'application/x-mpegURL');
    }, 20000);
  }

  function clearVideo() {
    srcLive = false; ready = false;
    try { video.pause(); } catch (e) {}
    while (video.firstChild) video.removeChild(video.firstChild);
    try { video.removeAttribute('src'); video.load(); } catch (e) {}
  }

  function armDog(ms) {
    clearTimeout(dogTimer);
    dogTimer = setTimeout(function () { if (playing && !ready) onVideoError('quá thời gian chờ'); }, ms);
  }

  function startSrc(token, url, type, dog) {
    if (token !== srcToken || !playing) return;
    try {
      var s = document.createElement('source');
      s.src = url; if (type) s.type = type;
      video.appendChild(s);
      srcLive = true;
      video.load();
      var p = video.play();
      if (p && p.catch) p.catch(function () {});
      armDog(dog);
    } catch (e) { onVideoError('lỗi bộ phát'); }
  }

  function setVideoSrc(url) {
    var token = ++srcToken, ch = channels[playIdx], mode = (ch && ch.mode) || plPref;
    clearVideo();
    curSrc = url; curRes = ''; qIdx = -1;
    resolveType(url, function (u, type) {
      if (token !== srcToken || !playing) return;
      u = u || url; curSrc = u; curType = type;
      var hls = type === 'application/x-mpegURL';
      curMode = (mode === 'svc' && svcOk !== false) ? 'svc' : 'tv';
      if (curMode === 'svc') {
        luna('open', { url: u, hls: hls, ua: ch && ch.uaIdx ? ch.uaIdx : 0, q: qPref }, function (r) {
          if (token !== srcToken || !playing) return;
          if (r && r.returnValue && r.url) {
            svcOk = true; startKeep();
            startSrc(token, r.url, (hls || type === 'video/mp2t') ? type : '', 25000);
          } else {
            curMode = 'tv'; direct();
          }
        }, 15000);
      } else direct();
      function direct() {
        stopKeep();
        if (!hls || qPref === 'auto') return startSrc(token, u, type, 15000);
        var called = false, wait = setTimeout(function () { go(u); }, MASTER_WAIT);
        function go(x) { if (called) return; called = true; clearTimeout(wait); startSrc(token, x, type, 15000); }
        loadMaster(u, function (m) {
          if (token !== srcToken || called) return;
          if (m.vars.length > 1 && !m.extAudio) { qIdx = pickVariant(m.vars, qTarget()); go(m.vars[qIdx].url); }
          else go(u);
        });
      }
    });
  }

  function restartCurrent() {
    var ch = channels[playIdx];
    if (!playing || !ch) return;
    if (ch.sources && ch.sources.length) setVideoSrc(ch.sources[ch.srcIdx || 0]);
    else startChannel(playIdx, 0, false);
  }

  // Lấy nguồn (nếu là link vtvgo) rồi phát. tryIdx: nguồn thứ mấy, refetched: đã xin link mới chưa
  function startChannel(i, tryIdx, refetched) {
    var ch = channels[i], token = ++playToken;
    showMsg(ch.vtvgoId ? 'Đang lấy luồng...' : 'Đang tải...', 0);
    function go(sources) {
      if (token !== playToken || !playing) return;
      ch.sources = sources;
      ch.srcIdx = tryIdx < sources.length ? tryIdx : 0;
      ch.refetched = refetched;
      setVideoSrc(sources[ch.srcIdx]);
    }
    if (!ch.vtvgoId) { go([ch.url]); return; }
    fetchSources(ch.vtvgoId, function (err, data) {
      if (token !== playToken || !playing) return;
      if (err) {
        ch.lastErr = err;
        showMsg(err + '. Back: về danh sách, ▲▼: đổi kênh.', 0);
        return;
      }
      if (data.name && ch.autoName) {
        ch.name = data.name; ch.autoName = false;
        nameCache[ch.vtvgoId] = data.name;
        lsSet('vtv_names', JSON.stringify(nameCache));
        setLabel(i); showOsd();
      }
      go(data.sources);
    });
  }

  function play(i) {
    if (i < 0 || i >= channels.length) return;
    var ch = channels[i];
    playIdx = i; sel = i; playing = true;
    ch.mode = null; ch.altTried = false; ch.uaIdx = 0;
    lastPlayAt = now(); ctlFocus = -1; curRes = '';
    lsSet('vtv_last', ch.url);
    $('gridView').style.display = 'none';
    $('playerView').style.display = 'block';
    showOsd();
    startChannel(i, 0, false);
  }

  function stop() {
    playToken++; srcToken++;
    clearTimeout(dogTimer);
    playing = false;
    stopKeep();
    try { if (pendingText !== null) applyList(pendingText); } catch (e) {}
    $('playerView').style.display = 'none';
    $('gridView').style.display = 'block';
    hideOsd(); showMsg('', 0);
    try { scrollToSel(); } catch (e) {}
    clearVideo();
  }

  function zap(d) {
    if (!channels.length) return;
    play((playIdx + d + channels.length) % channels.length);
  }

  function onVideoPlaying() {
    ready = true; clearTimeout(dogTimer); showMsg('', 0);
    var ch = channels[playIdx];
    if (ch) { ch.refetched = false; }   // luồng đã chạy: lần rớt mạng sau cho phép xin link mới lại
    readSize();
  }
  function readSize() {
    if (!playing || !video.videoWidth) return;
    var r = video.videoWidth + 'x' + video.videoHeight;
    if (r !== curRes) { curRes = r; refreshOsdText(); }
  }
  function onVideoWaiting() { if (playing) { showMsg(ready ? 'Đang đệm...' : 'Đang kết nối...', 0); ready = false; armDog(20000); } }

  // Lỗi / treo: 1) link vtvgo: xin link mới (token có thể hết hạn) 2) thử trình phát còn lại 3) thử nguồn dự phòng kế tiếp
  function onVideoError(detail) {
    if (!playing || playIdx < 0) return;
    var ch = channels[playIdx], why = detail ? ' [' + detail + ']' : '';
    clearTimeout(dogTimer);
    if (!ch.sources) return;
    if (ch.vtvgoId && !ch.refetched) {
      showMsg('Lỗi phát, đang lấy luồng mới...', 0);
      startChannel(playIdx, ch.srcIdx || 0, true);
      return;
    }
    if (!ch.altTried && svcOk !== false) {
      ch.altTried = true;
      ch.mode = ((ch.mode || plPref) === 'tv') ? 'svc' : 'tv';
      showMsg('Thử trình phát: ' + PNAME[ch.mode] + '...' + why, 0);
      setVideoSrc(ch.sources[ch.srcIdx || 0]);
      return;
    }
    if (ch.srcIdx + 1 < ch.sources.length) {
      ch.srcIdx++; ch.mode = null; ch.altTried = false;
      showMsg('Nguồn lỗi, đổi sang nguồn ' + (ch.srcIdx + 1) + '/' + ch.sources.length + '...' + why, 0);
      setVideoSrc(ch.sources[ch.srcIdx]);
      return;
    }
    showMsg('Không phát được kênh này' + why + '. Back: về danh sách, ▲▼: đổi kênh.', 0);
  }

  video.addEventListener('playing', onVideoPlaying, false);
  video.addEventListener('waiting', onVideoWaiting, false);
  video.addEventListener('loadedmetadata', readSize, false);
  video.addEventListener('resize', readSize, false);
  video.addEventListener('timeupdate', function () { if (!curRes) readSize(); }, false);
  video.addEventListener('error', function () { if (srcLive) onVideoError(''); }, false);
  video.addEventListener('ended', function () { if (srcLive && playing) onVideoError('mất luồng'); }, false);

  // ---------- Phím ----------
  var numBuf = '', numTimer = 0, numOsd = $('numOsd');

  function showNum(text, ms) {
    numOsd.textContent = text; numOsd.style.display = text ? 'block' : 'none';
    clearTimeout(numTimer);
    if (text && ms) numTimer = setTimeout(function () { numOsd.style.display = 'none'; }, ms);
  }
  function commitNum() {
    clearTimeout(numTimer);
    var n = parseInt(numBuf, 10);
    numBuf = '';
    if (n >= 1 && n <= channels.length) { showNum('', 0); play(n - 1); }
    else showNum('Không có kênh ' + n, 1800);
  }
  function numKey(d) {
    if (!channels.length) return;
    if (numBuf.length >= 3) numBuf = '';
    numBuf += d;
    var n = parseInt(numBuf, 10);
    if (n === 0) { numBuf = ''; return; }
    showNum('Kênh ' + numBuf + '_', 0);
    if (!playing && n >= 1 && n <= channels.length) { sel = n - 1; scrollToSel(); }   // danh sách: ô chọn nhảy tới kênh ngay
    clearTimeout(numTimer);
    if (n * 10 > channels.length || numBuf.length >= 3) commitNum();
    else numTimer = setTimeout(commitNum, 1200);
  }

  function isBack(k) { return k === 461 || k === 8 || k === 27 || k === 10009; }
  function goBack() {
    if (now() - lastBackAt < 250) return;   // một lần bấm có thể tới bằng 2 đường (phím + lịch sử)
    lastBackAt = now();
    if (playing) { stop(); return; }
    try { window.close(); } catch (e) {}
  }

  function onKeyDown(e) {
    var k = e.keyCode, digit = (k >= 48 && k <= 57) ? k - 48 : ((k >= 96 && k <= 105) ? k - 96 : -1);
    if (digit >= 0) { numKey(digit); e.preventDefault(); return; }
    if (isBack(k)) {
      if (!playing && now() - lastBackAt < 800) { e.preventDefault(); return; }   // vừa về lưới: không thoát app
      goBack(); e.preventDefault(); return;
    }
    if (k === 13 && numBuf) { commitNum(); e.preventDefault(); return; }
    // CH+/CH-, Play/Pause/Stop và phím màu: dùng được ở cả hai màn hình
    if (k === 427 || k === 33) { if (playing) zap(1); else move(-COLS); e.preventDefault(); return; }
    if (k === 428 || k === 34) { if (playing) zap(-1); else move(COLS); e.preventDefault(); return; }
    if (k === 403) { if (!playing) syncList(true); e.preventDefault(); return; }                  // Đỏ: cập nhật danh sách
    if (k === 404) { if (playing) { ctlFocus = -1; togglePlayer(); showOsd(); } e.preventDefault(); return; }   // Xanh lá: đổi trình phát
    if (k === 405) { if (playing) { ctlFocus = -1; cycleQuality(); showOsd(); } e.preventDefault(); return; }  // Vàng: đổi chất lượng
    if (k === 406) { if (playing) stop(); e.preventDefault(); return; }                                       // Xanh dương: về danh sách
    if (k === 413) { if (playing) stop(); e.preventDefault(); return; }                                       // Stop
    if (k === 415) { if (!playing && channels.length) play(sel); e.preventDefault(); return; }                // Play
    if (playing) {
      if (k === 38) zap(1);
      else if (k === 40) zap(-1);
      else if (k === 13) {
        if (ctlFocus >= 0 && ctlVisible()) { if (!e.repeat) ctlActivate(ctlFocus); }
        else if (now() - lastPlayAt > 400) stop();   // OK: về danh sách
      }
      else if (k === 37 || k === 39) ctlMove(k === 39 ? 1 : -1);
      else showOsd();   // phím khác (Info...): hiện thanh tùy chọn
      e.preventDefault();
      return;
    }
    if (k === 37) move(-1);
    else if (k === 39) move(1);
    else if (k === 38) move(-COLS);
    else if (k === 40) move(COLS);
    else if (k === 13) play(sel);
    else return;
    e.preventDefault();
  }
  // Một số bản webOS chỉ gửi phím Back ở keyup: dự phòng khi đang xem
  function onKeyUp(e) {
    if (isBack(e.keyCode) && playing && now() - lastBackAt > 800) { goBack(); e.preventDefault(); }
  }
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('keyup', onKeyUp, true);

  // ---------- Magic Remote (con trỏ) ----------
  var mx = -1, my = -1;
  function cellOf(el) { while (el && el !== inner) { if (el._i !== undefined) return el._i; el = el.parentNode; } return -1; }
  inner.addEventListener('mousemove', function (e) {
    if (playing || (e.clientX === mx && e.clientY === my)) return;   // chỉ khi con trỏ thật sự di chuyển (cuộn dưới con trỏ không tính)
    mx = e.clientX; my = e.clientY;
    var i = cellOf(e.target);
    if (i >= 0 && i !== sel) { sel = i; scrollToSel(); }
  }, false);
  inner.addEventListener('click', function (e) { var i = cellOf(e.target); if (i >= 0 && !playing) play(i); }, false);
  function wheel(dy) {
    if (playing) return;
    var rows = dy > 0 ? 1 : -1, n = sel + rows * COLS;
    if (n < 0 || n >= channels.length) n = rows > 0 ? channels.length - 1 : sel % COLS;
    if (n !== sel) { sel = n; scrollToSel(); }
  }
  gridEl.addEventListener('wheel', function (e) { wheel(e.deltaY); e.preventDefault(); }, false);
  gridEl.addEventListener('mousewheel', function (e) { wheel(-e.wheelDelta); e.preventDefault(); }, false);

  var pv = $('playerView');
  pv.addEventListener('click', function (e) {
    if (e.target && e.target.tagName === 'BUTTON') return;
    if (ctlVisible()) hideOsd(); else showOsd();
  }, false);
  $('bPrev').addEventListener('click', function () { if (playing) { ctlFocus = -1; ctlActivate(0); } }, false);
  $('bList').addEventListener('click', function () { if (playing) stop(); }, false);
  $('bNext').addEventListener('click', function () { if (playing) { ctlFocus = -1; ctlActivate(2); } }, false);
  $('bPlayer').addEventListener('click', function () { if (playing) { ctlFocus = -1; ctlActivate(3); } }, false);
  $('bQual').addEventListener('click', function () { if (playing) { ctlFocus = -1; ctlActivate(4); } }, false);

  // ---------- Vòng đời: không phát nền ----------
  function onHide() {
    resumeOnShow = playing;
    if (playing) { srcToken++; playToken++; clearTimeout(dogTimer); stopKeep(); clearVideo(); showMsg('Đã dừng', 0); }
  }
  function onShow() {
    if (resumeOnShow && playing) { resumeOnShow = false; restartCurrent(); }
    syncList(false);
  }
  function visChanged() { if (document.hidden || document.webkitHidden) onHide(); else onShow(); }
  document.addEventListener('visibilitychange', visChanged, false);
  document.addEventListener('webkitvisibilitychange', visChanged, false);
  document.addEventListener('webOSRelaunch', onShow, false);

  // TV LG có thể không gửi phím Back tới trang mà đi lùi lịch sử: giữ một mục đệm trong lịch sử và coi mỗi lần lùi là Back
  function armHistory() {
    try { window.history.pushState({ vtv: 1 }, '', '#v'); } catch (e) {}
  }
  window.addEventListener('popstate', function () {
    if (playing) { goBack(); armHistory(); return; }
    if (now() - lastBackAt < 800) { armHistory(); return; }
    goBack();       // ở danh sách: thoát app
    armHistory();   // (nếu app chưa đóng kịp thì vẫn còn mục đệm)
  }, false);

  // ---------- Khởi động ----------
  window.addEventListener('resize', layout, false);
  armHistory();
  (function init() {
    var w = window.innerWidth || 1920, text = lsGet('vtv_list') || window.DEFAULT_CHANNELS || '', last = lsGet('vtv_last'), i;
    rem = w / 192;
    document.documentElement.style.fontSize = rem + 'px';
    updateCtlLabels();
    channels = parse(text);
    if (!channels.length && window.DEFAULT_CHANNELS) { text = window.DEFAULT_CHANNELS; channels = parse(text); }
    lastText = text;
    if (last) for (i = 0; i < channels.length; i++) if (channels[i].url === last) { sel = i; break; }   // nhớ kênh xem lần cuối
    render();
    emptyTxt.textContent = channels.length ? '' : 'Đang tải danh sách kênh...';
    resolveNames();
    syncList(false);
  })();
})();
