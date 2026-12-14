/* Dịch vụ JS của VTV Grid (Node 0.12 trên webOS 3.5 -> chỉ dùng ES5). Đóng vai trò như phần Java của bản Android:
 * api    {url, body, ua?} -> {returnValue:true, status, text, err}   (POST JSON, giống Api.java; status 0 = lỗi mạng)
 * fetch  {url}  -> {returnValue:true, text, direct?}  hoặc {returnValue:false, err}   (tải file .txt Google Drive, playlist...)
 * resolve{url}  -> {returnValue:true, url, hls, ts, good}
 * Dùng bộ chứng chỉ gốc kèm theo (cacerts.pem) vì TV đời cũ thiếu chứng chỉ mới; lỗi thì thử lại bằng bộ mặc định. */
var Service = require('webos-service');
var http = require('http');
var https = require('https');
var urlmod = require('url');
var fs = require('fs');
var path = require('path');

var service = new Service('com.vtvgrid.tv.service');

var UA = 'Mozilla/5.0 (Linux; Android 6.0.1) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/100.0.0.0 Safari/537.36';
var UAS = [UA, 'VLC/3.0.18 LibVLC/3.0.18', 'curl/7.88.1'];
var MAX_BYTES = 6000000;

var CA = null;
try {
  var pem = fs.readFileSync(path.join(__dirname, 'cacerts.pem'), 'utf8');
  CA = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
  if (CA && !CA.length) CA = null;
} catch (e) { CA = null; }

function isHtml(t) {
  var h = t.replace(/^\s+/, '').substring(0, 600).toLowerCase();
  return h.indexOf('<!doctype') === 0 || h.indexOf('<html') >= 0 || h.indexOf('<head>') >= 0;
}

function errText(e) {
  var c = e && e.code, m = String((e && e.message) || '');
  if (c === 'ENOTFOUND' || c === 'EAI_AGAIN') return 'không tìm thấy máy chủ / mất mạng';
  if (c === 'ETIMEDOUT' || c === 'ESOCKETTIMEDOUT' || m === 'timeout') return 'quá thời gian chờ';
  if (isCertErr(e)) return 'lỗi chứng chỉ bảo mật';
  return c || m || 'lỗi mạng';
}
function isCertErr(e) {
  var c = String((e && e.code) || ''), m = String((e && e.message) || '');
  return /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ISSUER/i.test(c) || /certificate|self signed/i.test(m);
}

// Một yêu cầu GET. cb(err, res, req)
function get(u, ua, useCa, cb) {
  var done = false, o, lib, opt, req;
  function fin(a, b, c) { if (!done) { done = true; cb(a, b, c); } }
  try {
    o = urlmod.parse(u);
    if (o.protocol !== 'http:' && o.protocol !== 'https:') return fin(new Error('giao thức lạ'));
    lib = o.protocol === 'https:' ? https : http;
    opt = { hostname: o.hostname, port: o.port, path: o.path, method: 'GET', agent: false,
            headers: { 'User-Agent': ua, 'Accept': '*/*' } };
    if (o.protocol === 'https:' && useCa && CA) opt.ca = CA;
    req = lib.request(opt, function (res) { fin(null, res, req); });
    req.on('error', function (e) { fin(e); });
    req.setTimeout(15000, function () { fin(new Error('timeout')); try { req.abort(); } catch (e) {} });
    req.end();
  } catch (e) { fin(e); }
}

// GET có thử lại bằng chứng chỉ mặc định khi lỗi chứng chỉ
function getRetry(u, ua, cb) {
  get(u, ua, true, function (err, res, req) {
    if (err && isCertErr(err) && CA) return get(u, ua, false, cb);
    cb(err, res, req);
  });
}

function resolveLoc(base, loc) { return urlmod.resolve(base, loc); }

function htmlRedirect(html, base) {
  var pats = [
    /<meta[^>]+http-equiv\s*=\s*["']?refresh["']?[^>]*content\s*=\s*["'][^"']*url\s*=\s*([^"'>\s]+)/i,
    /location\.replace\(\s*["']([^"']+)["']/,
    /location(?:\.href)?\s*=\s*["']([^"']+)["']/
  ], i, m, u;
  for (i = 0; i < pats.length; i++) {
    m = pats[i].exec(html);
    if (!m) continue;
    try { u = resolveLoc(base, m[1].trim()); } catch (e) { continue; }
    if (u !== base && /^https?:/i.test(u)) return u;
  }
  return null;
}

// Tải văn bản với một User-Agent. cb({text, err, direct})
function getTextOnce(start, ua, cb) {
  var hop = 0;
  (function go(u) {
    if (hop++ >= 10) return cb({ err: 'chuyển hướng quá nhiều' });
    getRetry(u, ua, function (err, res, req) {
      if (err) return cb({ err: errText(err) });
      var code = res.statusCode;
      if (code >= 300 && code < 400) {
        res.resume();
        var loc = res.headers.location;
        if (!loc) return cb({ err: 'chuyển hướng lỗi (HTTP ' + code + ')' });
        return go(resolveLoc(u, loc));
      }
      if (code !== 200) { res.resume(); return cb({ err: 'HTTP ' + code }); }
      var ct = String(res.headers['content-type'] || '').toLowerCase();
      var upath = u.toLowerCase().split('?')[0];
      var isList = ct.indexOf('mpegurl') >= 0 || ct.indexOf('m3u') >= 0 || ct.indexOf('text/') === 0;
      if (!isList && (ct.indexOf('video/') === 0 || ct.indexOf('mp2t') >= 0 ||
          (ct.indexOf('octet-stream') >= 0 && /\.(ts|mp4|flv|mkv)$/.test(upath)))) {
        try { req.abort(); } catch (e) {}
        return cb({ direct: true, text: '' });
      }
      var chunks = [], size = 0, finished = false, first = true;
      function end() {
        if (finished) return; finished = true;
        var text = Buffer.concat(chunks).toString('utf8').replace(/﻿/g, '');
        if (isHtml(text)) {
          var next = htmlRedirect(text, u);
          if (next && hop < 10) return go(next);
          var why = 'trang web trung gian';
          try {
            var fin = urlmod.parse(u), fp = fin.pathname || '', op = urlmod.parse(start).pathname || '';
            if ((fp === '' || fp === '/') && op.length > 1) why = 'link rút gọn đã bị xoá (chuyển về trang chủ)';
            else if (/^ww\d+\./.test(fin.hostname || '')) why = 'tên miền hết hạn (trang đỗ tên miền)';
          } catch (e) {}
          return cb({ text: text, err: why });
        }
        cb({ text: text, err: '', url: u });
      }
      res.on('data', function (d) {
        if (finished) return;
        if (first) {
          first = false;
          if (!isList) {   // dữ liệu nhị phân (có byte 0 ngay đầu) là luồng video
            var k, n = Math.min(d.length, 512);
            for (k = 0; k < n; k++) if (d[k] === 0) { finished = true; try { req.abort(); } catch (e) {} return cb({ direct: true, text: '' }); }
          }
        }
        chunks.push(d); size += d.length;
        if (size >= MAX_BYTES) { try { req.abort(); } catch (e) {} end(); }
      });
      res.on('end', end);
      res.on('error', function (e) { if (!finished) { finished = true; cb({ err: errText(e) }); } });
    });
  })(start);
}

// Thử lần lượt vài User-Agent khi bị chặn / đưa về trang chủ
function getText(start, cb) {
  var i = 0, first = null;
  (function next() {
    getTextOnce(start, UAS[i], function (r) {
      if (i === 0) first = r;
      if (r.direct || (r.text && !isHtml(r.text))) return cb(r);
      var retry = !r.text ? (r.err === 'HTTP 403' || r.err === 'HTTP 400' || r.err === 'HTTP 429')
                          : (r.err === 'trang web trung gian' || String(r.err).indexOf('link rút gọn') === 0);
      if (retry && ++i < UAS.length) return next();
      cb(i === 0 ? r : first);
    });
  })();
}

// GitHub blob/raw (trang HTML) -> raw.githubusercontent.com
function githubRaw(s) {
  var m = /^https?:\/\/(?:www\.)?github\.com\/([^\/?#]+)\/([^\/?#]+)\/(?:blob|raw)\/(.+?)(?:[?#].*)?$/i.exec(s);
  return m ? 'https://raw.githubusercontent.com/' + m[1] + '/' + m[2] + '/' + m[3] : s;
}

service.register('fetch', function (message) {
  var u = message.payload && message.payload.url;
  if (!u) return message.respond({ returnValue: false, err: 'thiếu url' });
  u = githubRaw(String(u));
  getText(String(u), function (r) {
    if (r.direct) return message.respond({ returnValue: true, text: '', direct: true });
    if (r.text && !(isHtml(r.text) && r.err)) return message.respond({ returnValue: true, text: r.text, url: r.url });
    message.respond({ returnValue: false, err: r.err || 'không tải được' });
  });
});

/* ----------------------------------------------------------------------
 * api: POST JSON (giống Api.java của bản Android). Dùng bộ chứng chỉ gốc kèm theo, lỗi chứng chỉ thì thử lại bằng bộ mặc định.
 * Luôn trả returnValue:true; status = mã HTTP, 0 = lỗi mạng (kèm err).
 * -------------------------------------------------------------------- */
var API_UA = 'Mozilla/5.0 (Linux; Android 6.0.1) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/100.0.0.0 Safari/537.36';
var API_MAX = 2000000;

function postOnce(u, body, ua, useCa, cb) {
  var done = false, o, opt, req, data, timer;
  function fin(r) { if (!done) { done = true; clearTimeout(timer); cb(r); } }
  try {
    o = urlmod.parse(u);
    if (o.protocol !== 'http:' && o.protocol !== 'https:') return fin({ status: 0, text: '', err: 'giao thức lạ' });
    data = new Buffer(String(body || ''), 'utf8');
    opt = { hostname: o.hostname, port: o.port, path: o.path, method: 'POST', agent: false,
            headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/plain, */*',
                       'Content-Length': data.length, 'User-Agent': ua || API_UA } };
    if (o.protocol === 'https:' && useCa && CA) opt.ca = CA;
    req = (o.protocol === 'https:' ? https : http).request(opt, function (res) {
      var chunks = [], size = 0;
      res.on('data', function (d) {
        chunks.push(d); size += d.length;
        if (size > API_MAX) { try { req.abort(); } catch (e) {} fin({ status: 0, text: '', err: 'phản hồi quá lớn' }); }
      });
      res.on('end', function () { fin({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8'), err: '' }); });
      res.on('error', function (e) { fin({ status: 0, text: '', err: errText(e) }); });
    });
    req.on('error', function (e) { fin({ status: 0, text: '', err: errText(e), cert: isCertErr(e) }); });
    timer = setTimeout(function () { fin({ status: 0, text: '', err: 'quá thời gian chờ' }); try { req.abort(); } catch (e) {} }, 12000);
    req.write(data);
    req.end();
  } catch (e) { fin({ status: 0, text: '', err: String((e && e.message) || e) }); }
}

service.register('api', function (message) {
  var p = message.payload || {}, u = p.url;
  if (!u || !/^https?:\/\//i.test(String(u))) return message.respond({ returnValue: false, err: 'link lỗi' });
  postOnce(String(u), p.body, p.ua, true, function (r) {
    if (r.status === 0 && r.cert && CA) return postOnce(String(u), p.body, p.ua, false, function (r2) {
      message.respond({ returnValue: true, status: r2.status, text: r2.text, err: r2.err });
    });
    message.respond({ returnValue: true, status: r.status, text: r.text, err: r.err });
  });
});

// Đi theo chuyển hướng để biết link thật và có phải HLS không
function resolveOnce(start, ua, cb) {
  var hop = 0;
  (function go(u) {
    if (hop++ >= 8) return cb({ url: u, hls: /\.m3u8/i.test(u), good: false });
    getRetry(u, ua, function (err, res, req) {
      if (err) return cb({ url: u, hls: /\.m3u8/i.test(u), good: true });   // lỗi mạng: để bộ phát tự thử
      var code = res.statusCode;
      if (code >= 300 && code < 400) {
        res.resume();
        var loc = res.headers.location;
        if (!loc) return cb({ url: u, hls: /\.m3u8/i.test(u), good: false });
        return go(resolveLoc(u, loc));
      }
      var byName = /\.m3u8$/.test(u.toLowerCase().split('?')[0]);
      if (code !== 200) { res.resume(); return cb({ url: u, hls: byName, good: false }); }
      var ct = String(res.headers['content-type'] || '').toLowerCase(), got = false;
      res.once('data', function (d) {
        got = true;
        var head = d.slice(0, 2048).toString('binary');
        try { req.abort(); } catch (e) {}
        if (isHtml(head)) return cb({ url: u, hls: byName, good: false });
        var isHls = byName || ct.indexOf('mpegurl') >= 0 || head.indexOf('#EXTM3U') >= 0;
        // Luồng MPEG-TS thô (udpxy /rtp/, /udp/...): byte đồng bộ 0x47 ở đầu gói 188 byte
        var isTs = !isHls && (ct.indexOf('mp2t') >= 0 || (d.length > 0 && d[0] === 0x47 && (d.length <= 188 || d[188] === 0x47)));
        cb({ url: u, hls: isHls, ts: isTs, good: true });
      });
      res.on('end', function () { if (!got) cb({ url: u, hls: byName, good: true }); });
      res.on('error', function () { if (!got) { got = true; cb({ url: u, hls: byName, good: true }); } });
    });
  })(start);
}

service.register('resolve', function (message) {
  var u = message.payload && message.payload.url;
  if (!u) return message.respond({ returnValue: false, err: 'thiếu url' });
  var i = 0, first = null;
  (function next() {
    resolveOnce(String(u), UAS[i], function (r) {
      if (!first) first = r;
      if (r.good || ++i >= UAS.length) { var x = r.good ? r : first; return message.respond({ returnValue: true, url: x.url, hls: x.hls, ts: !!x.ts, good: x.good }); }
      next();
    });
  })();
});

/* ======================================================================
 * Máy chủ phụ trên 127.0.0.1 (chỉ máy này gọi được).
 * TV phát video bằng bộ phát có sẵn, nhưng bộ phát đó: không đổi được User-Agent/Referer, thiếu chứng chỉ https mới,
 * hay vấp khi link chuyển hướng lung tung. Khi kênh không phát được trực tiếp, app nhờ dịch vụ này tải hộ (giống bản Android
 * thử nhiều User-Agent) rồi đưa lại cho bộ phát qua http://127.0.0.1.
 *   open {url, hls?, ua?(số 0..3 hoặc chữ), referer?, origin?, headers?, q?} -> {url: link nội bộ để phát}
 *   ping / keep : giữ dịch vụ không bị TV tắt khi đang phát
 * ====================================================================== */
var PUA = [UA, 'VLC/3.0.18 LibVLC/3.0.18', 'okhttp/4.9.3', 'Lavf/58.76.100'];
var MAX_PLAYLIST = 3000000;
var server = null, PORT = 0, startWait = [], sessions = {}, sessOrder = [], sidN = 0;

function startServer(cb) {
  if (PORT) return cb(PORT);
  startWait.push(cb);
  if (server) return;
  server = http.createServer(onProxyReq);
  server.on('error', function () {
    if (PORT) return;
    var w = startWait; startWait = []; server = null;
    w.forEach(function (f) { f(0); });
  });
  server.listen(0, '127.0.0.1', function () {
    PORT = server.address().port;
    var w = startWait; startWait = [];
    w.forEach(function (f) { f(PORT); });
  });
}

// GET với tiêu đề tuỳ ý. cb(err, res, req)
function rawGet(u, headers, useCa, cb) {
  var done = false, o, lib, opt, req;
  function fin(a, b, c) { if (!done) { done = true; cb(a, b, c); } }
  try {
    o = urlmod.parse(u);
    if (o.protocol !== 'http:' && o.protocol !== 'https:') return fin(new Error('giao thức lạ'));
    lib = o.protocol === 'https:' ? https : http;
    opt = { hostname: o.hostname, port: o.port, path: o.path, method: 'GET', agent: false, headers: headers };
    if (o.protocol === 'https:' && useCa && CA) opt.ca = CA;
    req = lib.request(opt, function (res) { fin(null, res, req); });
    req.on('error', function (e) { fin(e); });
    req.setTimeout(20000, function () { fin(new Error('timeout')); try { req.abort(); } catch (e) {} });
    req.end();
  } catch (e) { fin(e); }
}
function rawGetRetry(u, headers, cb) {
  rawGet(u, headers, true, function (err, res, req) {
    if (err && isCertErr(err) && CA) return rawGet(u, headers, false, cb);
    cb(err, res, req);
  });
}
// Theo chuyển hướng (kể cả http <-> https). cb(err, res, req, linkCuối)
function fetchFollow(u, headers, cb) {
  var hop = 0;
  (function go(cur) {
    if (hop++ >= 8) return cb(new Error('chuyển hướng quá nhiều'));
    rawGetRetry(cur, headers, function (err, res, req) {
      if (err) return cb(err);
      var code = res.statusCode;
      if (code >= 300 && code < 400 && res.headers.location) {
        res.resume();
        return go(resolveLoc(cur, res.headers.location));
      }
      cb(null, res, req, cur);
    });
  })(u);
}

function upHeaders(s, req) {
  var h = { 'User-Agent': s.ua, 'Accept': '*/*' }, k;
  if (s.referer) h['Referer'] = s.referer;
  if (s.origin) h['Origin'] = s.origin;
  for (k in s.extra) if (s.extra.hasOwnProperty(k)) h[k] = s.extra[k];
  if (req && req.headers.range) h['Range'] = req.headers.range;
  return h;
}

function extOf(u) {
  var m = /\.(m3u8|m3u|ts|mp4|m4s|aac|mp3|key|vtt|webvtt|cmfv|cmfa)(?:[?#]|$)/i.exec(u.split('?')[0].split('#')[0] + (u.indexOf('?') >= 0 ? '?' : ''));
  return m ? '.' + m[1].toLowerCase() : '';
}
function purl(abs, sid, ext) {
  return 'http://127.0.0.1:' + PORT + '/p' + (ext !== undefined ? ext : extOf(abs)) + '?s=' + sid + '&u=' + encodeURIComponent(abs);
}

function qKeyS(h, bw) { return h > 0 ? h : (bw > 0 ? Math.round(bw / 3500) : 0); }
// Mỗi mức chất lượng chỉ giữ một luồng, rồi chọn luồng cao nhất không vượt mức q (giống app)
function filterMaster(ls, q) {
  var target = q === 'best' ? 2147483647 : (parseInt(q, 10) || 0);
  if (!target) return ls;
  var ent = [], i, j;
  for (i = 0; i < ls.length; i++) {
    var ln = ls[i].replace(/^\s+|\s+$/g, '');
    if (/^#EXT-X-STREAM-INF:/i.test(ln)) {
      for (j = i + 1; j < ls.length; j++) { var nx = ls[j].replace(/^\s+|\s+$/g, ''); if (nx && nx.charAt(0) !== '#') break; }
      if (j >= ls.length) continue;
      var bw = parseInt((/(?:^|[:,])BANDWIDTH=(\d+)/i.exec(ln) || [0, 0])[1], 10) || 0;
      var rs = /RESOLUTION=\d+x(\d+)/i.exec(ln), h = rs ? parseInt(rs[1], 10) : 0;
      ent.push({ a: i, b: j, key: qKeyS(h, bw), bw: bw });
    }
  }
  if (ent.length < 2) return ls;
  var best = -1, low = 0;
  for (i = 0; i < ent.length; i++) {
    if (ent[i].key < ent[low].key) low = i;
    if (ent[i].key <= target && (best < 0 || ent[i].key > ent[best].key || (ent[i].key === ent[best].key && ent[i].bw > ent[best].bw))) best = i;
  }
  if (best < 0) best = low;
  var drop = {};
  for (i = 0; i < ent.length; i++) if (i !== best) { drop[ent[i].a] = 1; drop[ent[i].b] = 1; }
  var out = [];
  for (i = 0; i < ls.length; i++) {
    if (drop[i]) continue;
    if (/^#EXT-X-I-FRAME-STREAM-INF:/i.test(ls[i].replace(/^\s+/, ''))) continue;
    out.push(ls[i]);
  }
  return out;
}

// Viết lại danh sách HLS: mọi link (đoạn video, khoá, danh sách con...) đi qua máy chủ phụ
function rewritePlaylist(text, base, sid, q) {
  var ls = text.replace(/^﻿/, '').split(/\r?\n/), i, out = [];
  if (q && q !== 'auto' && text.indexOf('#EXT-X-STREAM-INF') >= 0) ls = filterMaster(ls, q);
  for (i = 0; i < ls.length; i++) {
    var ln = ls[i], t = ln.replace(/^\s+|\s+$/g, '');
    if (!t) { out.push(ln); continue; }
    if (t.charAt(0) === '#') {
      out.push(t.indexOf('URI="') >= 0 ? t.replace(/URI="([^"]*)"/g, function (m, u) {
        if (!u || u.indexOf('data:') === 0) return m;
        return 'URI="' + purl(resolveLoc(base, u), sid) + '"';
      }) : t);
    } else out.push(purl(resolveLoc(base, t), sid));
  }
  return out.join('\n') + '\n';
}

function onProxyReq(req, res) {
  var q = urlmod.parse(req.url, true).query || {}, s = sessions[q.s], u = q.u, closed = false, upReq = null;
  if (!s || !u || !/^https?:\/\//i.test(u)) { res.writeHead(404); return res.end(); }
  req.on('close', function () { closed = true; try { if (upReq) upReq.abort(); } catch (e) {} });
  fetchFollow(u, upHeaders(s, req), function (err, up, rq, finalUrl) {
    upReq = rq;
    if (closed) { try { if (up) up.destroy(); if (rq) rq.abort(); } catch (e) {} return; }
    if (err) { res.writeHead(502); return res.end(); }
    var code = up.statusCode, ct = String(up.headers['content-type'] || '').toLowerCase();
    if (code !== 200 && code !== 206) { up.resume(); res.writeHead(code); return res.end(); }
    var isMedia = /^(video|audio)\//.test(ct) || ct.indexOf('mp2t') >= 0;
    var mode = isMedia ? 'stream' : 'peek', chunks = [], size = 0, sent = false;

    function startStream(first) {
      var h = {}, type = ct, p = finalUrl.toLowerCase().split('?')[0];
      if (!isMedia) {
        if (first && first.length && first[0] === 0x47) type = 'video/mp2t';
        else if (/\.ts$/.test(p)) type = 'video/mp2t';
        else if (/\.(mp4|m4s)$/.test(p)) type = 'video/mp4';
        else if (/\.aac$/.test(p)) type = 'audio/aac';
        else if (!type || type.indexOf('text/') === 0) type = 'application/octet-stream';
      }
      h['Content-Type'] = type;
      ['content-length', 'content-range', 'accept-ranges'].forEach(function (k) { if (up.headers[k]) h[k] = up.headers[k]; });
      res.writeHead(code, h);
      sent = true;
    }
    function write(d) {
      if (closed) return;
      if (!res.write(d)) { up.pause(); res.once('drain', function () { up.resume(); }); }
    }
    up.on('data', function (d) {
      if (closed) return;
      if (mode === 'peek') {
        var head = d.slice(0, 64).toString('binary').replace(/^[\s\xEF\xBB\xBF]+/, '');
        mode = head.indexOf('#EXTM3U') === 0 ? 'list' : 'stream';
      }
      if (mode === 'list') {
        chunks.push(d); size += d.length;
        if (size > MAX_PLAYLIST) { try { rq.abort(); } catch (e) {} }
        return;
      }
      if (!sent) startStream(d);
      write(d);
    });
    up.on('end', function () {
      if (closed) return;
      if (mode === 'list') {
        var out = rewritePlaylist(Buffer.concat(chunks).toString('utf8'), finalUrl, q.s, s.q);
        res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-cache', 'Content-Length': Buffer.byteLength(out) });
        return res.end(out);
      }
      if (!sent) res.writeHead(200);
      res.end();
    });
    up.on('error', function () { if (!closed) { try { res.end(); } catch (e) {} } });
    res.on('close', function () { closed = true; try { rq.abort(); } catch (e) {} });
  });
}

function strMap(o) {
  var out = {}, k;
  if (!o || typeof o !== 'object') return out;
  for (k in o) if (o.hasOwnProperty(k) && /^[A-Za-z0-9-]{1,40}$/.test(k) && !/^(host|content-length|connection|range)$/i.test(k)) out[k] = String(o[k]).replace(/[\r\n]/g, '').substring(0, 1500);
  return out;
}

service.register('open', function (message) {
  var p = message.payload || {}, u = p.url;
  if (!u || !/^https?:\/\//i.test(String(u))) return message.respond({ returnValue: false, err: 'link lỗi' });
  startServer(function (port) {
    if (!port) return message.respond({ returnValue: false, err: 'không mở được dịch vụ phát' });
    var sid = ++sidN, ua = (typeof p.ua === 'string' && p.ua) ? p.ua : PUA[(parseInt(p.ua, 10) || 0) % PUA.length];
    sessions[sid] = { ua: ua, referer: p.referer ? String(p.referer) : '', origin: p.origin ? String(p.origin) : '', extra: strMap(p.headers), q: p.q ? String(p.q) : 'auto' };
    sessOrder.push(sid);
    while (sessOrder.length > 24) delete sessions[sessOrder.shift()];
    message.respond({ returnValue: true, url: purl(String(u), sid, p.hls ? '.m3u8' : undefined) });
  });
});

// Giữ dịch vụ sống khi đang phát qua máy chủ phụ (TV hay tự tắt dịch vụ nhàn rỗi)
var keepers = [], keepAct = null;
try { service.activityManager.create('vtvgrid-keepalive', function (activity) { keepAct = activity; }); } catch (e) {}
service.register('ping', function (message) { message.respond({ returnValue: true }); });
service.register('keep', function (message) {
  message.respond({ returnValue: true, subscribed: true });
  if (message.isSubscription) { keepers.push(message); while (keepers.length > 4) keepers.shift(); }
});
setInterval(function () {
  var i, alive = [];
  for (i = 0; i < keepers.length; i++) { try { keepers[i].respond({ returnValue: true, alive: true }); alive.push(keepers[i]); } catch (e) {} }
  keepers = alive;
}, 15000);
