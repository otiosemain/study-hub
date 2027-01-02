/* Keira Study — shared progress sync (Google sign-in + Firebase Realtime Database)
   + lightweight daily activity, active-study-time, star ledger, and radar logging.
   Works offline: every page keeps progress in localStorage under "ks:<subject>:<key>".
   This file adds optional cloud sync and loads hub-ux.js for shared Stars & Next-up cues. */
(function () {
  'use strict';
  var CFG = {
    apiKey: 'AIzaSyAufSynGj9GfZfYTGM23cq2ESdKlienaSw',
    authDomain: 'keira-study-19aa6.firebaseapp.com',
    databaseURL: 'https://keira-study-19aa6-default-rtdb.asia-southeast1.firebasedatabase.app',
    projectId: 'keira-study-19aa6',
    storageBucket: 'keira-study-19aa6.firebasestorage.app',
    messagingSenderId: '244133783793',
    appId: '1:244133783793:web:0a8e4502cca2877d682150'
  };
  var SDK = 'https://www.gstatic.com/firebasejs/13.4.0/';
  var SITE = 'https://otiosemain.github.io/study-hub/';
  var PFX = 'ks:', META = 'ks:_';            // data keys start with ks:<subject>:, meta keys with ks:_
  var SELF_SRC = (document.currentScript && document.currentScript.src) || '';
  var LS; try { LS = window.localStorage; LS.getItem('x'); } catch (e) { LS = null; }
  var KS = window.KS = window.KS || {};
  KS.state = 'off'; KS.user = null;
  var loadedAt = Date.now(), interacted = false;
  ['pointerdown', 'keydown'].forEach(function (ev) { addEventListener(ev, function () { interacted = true; }, { once: true, capture: true }); });

  // ---- Malaysia date helper (Asia/Kuala_Lumpur, permanent UTC+8) ----
  function mytDate(ts) {
    var d = new Date((ts == null ? Date.now() : ts) + 8 * 3600000);
    return d.getUTCFullYear() + '-' + ('0' + (d.getUTCMonth() + 1)).slice(-2) + '-' + ('0' + d.getUTCDate()).slice(-2);
  }
  KS.mytDate = mytDate;

  if (!LS) return;
  var proto = Storage.prototype, rawSet = proto.setItem, rawRemove = proto.removeItem;
  function isForeign(s) { return /phonics/i.test(String(s || '')); }   // other learners' apps sharing this Firebase project: never read, copied, counted or written
  KS.isForeign = isForeign;
  function isData(k) { if (typeof k !== 'string' || k.indexOf(PFX) !== 0 || k.indexOf(META) === 0) return false; var r = k.slice(PFX.length), i = r.indexOf(':'); return !isForeign(i < 0 ? r : r.slice(0, i)); }
  function tsMap() { try { return JSON.parse(LS.getItem('ks:_ts') || '{}'); } catch (e) { return {}; } }
  function setTs(k, t) { var m = tsMap(); m[k] = t; rawSet.call(LS, 'ks:_ts', JSON.stringify(m)); }
  function getDevId() {
    var id = LS.getItem('ks:_dev');
    if (!id) { id = 'd' + Math.random().toString(36).slice(2, 10); rawSet.call(LS, 'ks:_dev', id); }
    return id;
  }
  KS.getDevId = getDevId;

  // ---- track every local change to ks:* keys ----
  var pending = {}, timer = null, fb = null, inHook = false;
  proto.setItem = function (k, v) {
    var prev = this === LS ? LS.getItem(k) : null;
    rawSet.call(this, k, v);
    if (this === LS && isData(k)) {
      setTs(k, Date.now());
      pending[k] = 1;
      schedule();
      if (!inHook && k.indexOf('ks:log:') !== 0 && k !== 'ks:hub:stars') {
        inHook = true;
        try { onSubjectWrite(k, prev, String(v)); } catch (e) {}
        inHook = false;
      }
      try { window.dispatchEvent(new CustomEvent('ks-local-change', { detail: { key: k } })); } catch (e) {}
    }
  };
  proto.removeItem = function (k) {
    rawRemove.call(this, k);
    if (this === LS && isData(k)) {
      setTs(k, Date.now());
      pending[k] = 1;
      schedule();
      try { window.dispatchEvent(new CustomEvent('ks-local-change', { detail: { key: k } })); } catch (e) {}
    }
  };
  function schedule() { if (!fb || !KS.user) return; clearTimeout(timer); timer = setTimeout(flush, 1500); }
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') { flushActiveTime(); flush(); }
  });
  window.addEventListener('pagehide', function () { flushActiveTime(); flush(); });

  // ---- cloud path encoding: users/{uid}/kv/{subject}/{key} = {v, t} ----
  function enc(s) { return s.replace(/[.#$\[\]\/%]/g, function (c) { return '%' + c.charCodeAt(0).toString(16).toUpperCase(); }); }
  function dec(s) { return s.replace(/%([0-9A-F]{2})/g, function (_, h) { return String.fromCharCode(parseInt(h, 16)); }); }
  function split(k) { var r = k.slice(PFX.length), i = r.indexOf(':'); return i < 0 ? null : [r.slice(0, i), r.slice(i + 1)]; }
  function cloudPath(k) { var p = split(k); return p ? enc(p[0]) + '/' + enc(p[1]) : null; }

  function flush() {
    if (!fb || !KS.user) return;
    clearTimeout(timer);
    var keys = Object.keys(pending); if (!keys.length) return;
    pending = {};
    var upd = {}, ts = tsMap();
    keys.forEach(function (k) {
      var p = cloudPath(k); if (!p) return;
      var v = LS.getItem(k);
      upd[p] = v === null ? null : { v: v, t: ts[k] || Date.now() };
    });
    fb.update(fb.ref(fb.db, 'users/' + KS.user.uid + '/kv'), upd).then(function () { setUI('on'); })
      .catch(function (e) { keys.forEach(function (k) { pending[k] = 1; }); setUI('err', e); });
  }

  // ---- merge rules ----
  function J(s, d) { try { var x = JSON.parse(s); return x == null ? d : x; } catch (e) { return d; } }
  function attemptKey(a) { return JSON.stringify(a); }
  function mergeAttempts(a, b, cap) {
    var seen = {}, out = [];
    a.concat(b).forEach(function (x) { if (x && typeof x === 'object') { var id = attemptKey(x); if (!seen[id]) { seen[id] = 1; out.push(x); } } });
    out.sort(function (x, y) { var tx = x.ts || Date.parse(x.d || 0) || 0, ty = y.ts || Date.parse(y.d || 0) || 0; return tx - ty; });
    var pct = function (x) { return x.p != null ? x.p : (x.n ? 100 * x.s / x.n : 0); };
    var best = out.reduce(function (m, x) { return !m || pct(x) > pct(m) ? x : m; }, null);
    var tail = out.slice(-cap);
    if (best && tail.indexOf(best) < 0) tail.unshift(best);     // never lose the best score
    return tail;
  }

  // ---- merge rules for NEW Phase 1 keys (ks:hub:stars, ks:log:daily, ks:log:radar) ----
  function mergeStars(lv, cv) {
    var A = J(lv, {}), B = J(cv, {});
    if (!A || typeof A !== 'object') A = {};
    if (!B || typeof B !== 'object') B = {};
    var out = { v: 1, s: {} };
    var subjs = {};
    Object.keys(A.s || {}).concat(Object.keys(B.s || {})).forEach(function (k) { subjs[k] = 1; });
    Object.keys(subjs).forEach(function (subj) {
      var a = (A.s && A.s[subj]) || {}, b = (B.s && B.s[subj]) || {}, o = { learn: {}, notes: {}, cards10: {}, quiz: {}, exam: {}, mistakesCleared: 0 };
      ['learn', 'notes', 'cards10'].forEach(function (f) {
        var fa = a[f] || {}, fb2 = b[f] || {};
        Object.keys(fa).concat(Object.keys(fb2)).forEach(function (u) {
          o[f][u] = Math.max(+fa[u] || 0, +fb2[u] || 0);
        });
      });
      ['quiz', 'exam'].forEach(function (f) {
        var fa = a[f] || {}, fb2 = b[f] || {};
        Object.keys(fa).concat(Object.keys(fb2)).forEach(function (id) {
          o[f][id] = Math.max(+fa[id] || 0, +fb2[id] || 0);
        });
      });
      o.mistakesCleared = Math.max(+a.mistakesCleared || 0, +b.mistakesCleared || 0);
      if (subj === 'math' && (a.typed || b.typed)) {
        o.typed = {};
        [a.typed, b.typed].forEach(function (tp) {
          if (tp && typeof tp === 'object') Object.keys(tp).forEach(function (tu) {
            var n = tp[tu];
            if (/^[1-8]$/.test(tu) && typeof n === 'number' && isFinite(n)) o.typed[tu] = Math.max(o.typed[tu] || 0, Math.trunc(n));
          });
        });
      }
      out.s[subj] = o;
    });
    return JSON.stringify(out);
  }

  function mergeDailyLog(lv, cv) {
    var A = J(lv, {}), B = J(cv, {});
    if (!A || typeof A !== 'object') A = {};
    if (!B || typeof B !== 'object') B = {};
    var dates = {};
    Object.keys(A).concat(Object.keys(B)).forEach(function (d) { if (/^\d{4}-\d{2}-\d{2}$/.test(d)) dates[d] = 1; });
    var sorted = Object.keys(dates).sort().slice(-366);
    var out = {};
    sorted.forEach(function (d) {
      var a = A[d] || {}, b = B[d] || {};
      var secDev = {};
      var ad = a.secDev || {}, bd = b.secDev || {};
      Object.keys(ad).concat(Object.keys(bd)).forEach(function (dev) {
        var x = ad[dev] || {}, y = bd[dev] || {}, m = {};
        Object.keys(x).concat(Object.keys(y)).forEach(function (s) { m[s] = Math.max(+x[s] || 0, +y[s] || 0); });
        secDev[dev] = m;
      });
      var sec = {};
      if (Object.keys(secDev).length) {
        Object.keys(secDev).forEach(function (dev) {
          Object.keys(secDev[dev]).forEach(function (s) { sec[s] = (sec[s] || 0) + secDev[dev][s]; });
        });
      }
      var as = a.sec || {}, bs = b.sec || {};
      Object.keys(as).concat(Object.keys(bs)).forEach(function (s) {
        sec[s] = Math.max(sec[s] || 0, +as[s] || 0, +bs[s] || 0);
      });
      function unionList(la, lb, keyFn, cap) {
        var seen = {}, res = [];
        (Array.isArray(la) ? la : []).concat(Array.isArray(lb) ? lb : []).forEach(function (it) {
          if (!it || typeof it !== 'object') return;
          var id = keyFn(it);
          if (!seen[id]) { seen[id] = 1; res.push(it); }
        });
        res.sort(function (x, y) { return (+x.ts || 0) - (+y.ts || 0); });
        return res.slice(-cap);
      }
      var items = unionList(a.items, b.items, function (x) { return [x.s, x.u, x.t, x.k, x.ts].join('|'); }, 200);
      var scores = unionList(a.scores, b.scores, function (x) { return [x.s, x.u, x.k, x.sc, x.n, x.ts].join('|'); }, 100);
      out[d] = {
        sec: sec,
        secDev: secDev,
        stars: Math.max(+a.stars || 0, +b.stars || 0),
        items: items,
        scores: scores
      };
    });
    return JSON.stringify(out);
  }

  function mergeRadar(lv, cv) {
    var A = J(lv, {}), B = J(cv, {});
    if (!A || typeof A !== 'object') A = {};
    if (!B || typeof B !== 'object') B = {};
    var out = { dev: {}, s: {} };
    var ad = A.dev || {}, bd = B.dev || {};
    var devs = {};
    Object.keys(ad).concat(Object.keys(bd)).forEach(function (d) { devs[d] = 1; });
    Object.keys(devs).forEach(function (dev) {
      var x = ad[dev] || {}, y = bd[dev] || {}, dm = {};
      Object.keys(x).concat(Object.keys(y)).forEach(function (subj) {
        var xs = x[subj] || {}, ys = y[subj] || {}, sm = { obj: { ok: 0, tot: 0 }, struct: { ok: 0, tot: 0 }, units: {} };
        ['obj', 'struct'].forEach(function (qt) {
          var qx = xs[qt] || {}, qy = ys[qt] || {};
          sm[qt] = { ok: Math.max(+qx.ok || 0, +qy.ok || 0), tot: Math.max(+qx.tot || 0, +qy.tot || 0) };
        });
        var xu = xs.units || {}, yu = ys.units || {};
        Object.keys(xu).concat(Object.keys(yu)).forEach(function (u) {
          var ux = xu[u] || {}, uy = yu[u] || {};
          sm.units[u] = {
            obj: { ok: Math.max(+(ux.obj && ux.obj.ok) || 0, +(uy.obj && uy.obj.ok) || 0), tot: Math.max(+(ux.obj && ux.obj.tot) || 0, +(uy.obj && uy.obj.tot) || 0) },
            struct: { ok: Math.max(+(ux.struct && ux.struct.ok) || 0, +(uy.struct && uy.struct.ok) || 0), tot: Math.max(+(ux.struct && ux.struct.tot) || 0, +(uy.struct && uy.struct.tot) || 0) }
          };
        });
        dm[subj] = sm;
      });
      out.dev[dev] = dm;
    });
    // Aggregate across devices into out.s for easy reading
    Object.keys(out.dev).forEach(function (dev) {
      var dm = out.dev[dev];
      Object.keys(dm).forEach(function (subj) {
        if (!out.s[subj]) out.s[subj] = { obj: { ok: 0, tot: 0 }, struct: { ok: 0, tot: 0 }, units: {} };
        var dst = out.s[subj], src = dm[subj];
        dst.obj.ok += src.obj.ok; dst.obj.tot += src.obj.tot;
        dst.struct.ok += src.struct.ok; dst.struct.tot += src.struct.tot;
        Object.keys(src.units || {}).forEach(function (u) {
          if (!dst.units[u]) dst.units[u] = { obj: { ok: 0, tot: 0 }, struct: { ok: 0, tot: 0 } };
          dst.units[u].obj.ok += src.units[u].obj.ok; dst.units[u].obj.tot += src.units[u].obj.tot;
          dst.units[u].struct.ok += src.units[u].struct.ok; dst.units[u].struct.tot += src.units[u].struct.tot;
        });
      });
    });
    return JSON.stringify(out);
  }

  // ---- Speaking Corner (ks:speaking:sNNN:aN answer records): field-level merge so neither side is ever lost ----
  function speakMergeAnswer(lv, lt, cv, ct) {
    var A = J(lv, null), B = J(cv, null);
    if (!A || typeof A !== 'object' || Array.isArray(A)) return cv; if (!B || typeof B !== 'object' || Array.isArray(B)) return lv;
    var ta = +A.ts || lt || 0, tb = +B.ts || ct || 0, newer = ta >= tb ? A : B, o = {}, k;
    for (k in (ta >= tb ? B : A)) o[k] = (ta >= tb ? B : A)[k];
    for (k in newer) o[k] = newer[k];
    function items(f, ft) {
      var va = A[f] || {}, vb = B[f] || {}, ma = A[ft] || {}, mb = B[ft] || {}, out = {}, outt = {}, seen = {};
      Object.keys(va).concat(Object.keys(vb)).forEach(function (i) {
        if (seen[i]) return; seen[i] = 1;
        var x = +ma[i] || ta, y = +mb[i] || tb;
        if (!(i in vb) || ((i in va) && x >= y)) { out[i] = va[i]; outt[i] = x; } else { out[i] = vb[i]; outt[i] = y; }
      });
      o[f] = out; o[ft] = outt;
    }
    items('b', 'bt'); items('c', 'ct');
    o.done = !!(A.done || B.done);
    if ('solved' in A || 'solved' in B) o.solved = !!(A.solved || B.solved);
    if ('tries' in A || 'tries' in B) o.tries = Math.max(+A.tries || 0, +B.tries || 0);
    var sa = A.r && A.r.score != null ? +A.r.score : -1, sb = B.r && B.r.score != null ? +B.r.score : -1;
    o.r = sa < 0 && sb < 0 ? (newer.r || null) : (sa > sb ? A.r : sb > sa ? B.r : newer.r);
    var best = Math.max(+A.best || -1, +B.best || -1, sa, sb); if (best >= 0) o.best = best;
    o.ts = Math.max(ta, tb);
    return JSON.stringify(o);
  }
  function speakMerge(sub, lv, lt, cv, ct) {
    if (/^s\d+:a\d+$/.test(sub)) return speakMergeAnswer(lv, lt, cv, ct);
    return null;                                    // -read maps (days, badges) and runs-quiz use the general union rules below
  }
  // ---- answer log ks:<subject>:ready (union merge; records are only ever added) ----
  // {v:1, s:<log start ms>, b:{id:1 missed before start}, w:{unit:[quiz index]} unresolved wrong-list positions,
  //  f:{id:[ok, t, src, exposure]} first logged attempt (earliest wins), e:{eventId:[id, ok, t, src]} later attempts}
  function readyNorm(x) {
    if (!x || typeof x !== 'object' || Array.isArray(x)) x = {};
    var o = { v: 1, s: +x.s || 0, b: {}, w: {}, f: {}, e: {} }, k;
    if (x.b && typeof x.b === 'object') for (k in x.b) if (x.b[k]) o.b[k] = 1;
    if (x.w && typeof x.w === 'object') for (k in x.w) if (Array.isArray(x.w[k])) o.w[k] = x.w[k].map(Number).filter(function (n) { return n >= 0 && n === Math.floor(n); });
    if (x.f && typeof x.f === 'object') for (k in x.f) if (Array.isArray(x.f[k])) o.f[k] = x.f[k];
    if (x.e && typeof x.e === 'object') for (k in x.e) if (Array.isArray(x.e[k])) o.e[k] = x.e[k];
    return o;
  }
  var READY_EXP = { a: 4, r: 3, u: 2, n: 1 };       // when two copies disagree, keep the more cautious label
  function mergeReady(lv, cv) {
    var A = readyNorm(J(lv, null)), B = readyNorm(J(cv, null)), o = { v: 1, s: 0, b: {}, w: {}, f: {}, e: {} }, k;
    o.s = !A.s ? B.s : !B.s ? A.s : Math.min(A.s, B.s);
    [A, B].forEach(function (X) {
      for (k in X.b) o.b[k] = 1;
      for (k in X.w) {
        var cur = o.w[k] || [];
        X.w[k].forEach(function (n) { if (cur.indexOf(n) < 0) cur.push(n); });
        cur.sort(function (x, y) { return x - y; });
        o.w[k] = cur;
      }
      for (k in X.e) if (!(k in o.e)) o.e[k] = X.e[k];
      for (k in X.f) {
        var x = X.f[k], y = o.f[k];
        if (!y) { o.f[k] = x.slice(); continue; }
        var tx = +x[1] || 0, ty = +y[1] || 0, pick = y;
        if (tx < ty || (tx === ty && JSON.stringify(x) < JSON.stringify(y))) pick = x;
        var ex = (READY_EXP[x[3]] || 0) >= (READY_EXP[y[3]] || 0) ? x[3] : y[3];
        o.f[k] = [pick[0], pick[1], pick[2], ex || pick[3]];
      }
    });
    return JSON.stringify(o);
  }
  KS._mergeReady = mergeReady;

  function mergeTyped(lv, cv, newerLocal) {
    function parse(v) {
      try { var x = JSON.parse(v); return obj(x) && x.v === 1 && obj(x.u) ? x : null; } catch (e) { return null; }
    }
    function obj(x) { return !!x && typeof x === 'object' && !Array.isArray(x); }
    function num(x) { return typeof x === 'number' && isFinite(x); }
    var A = parse(lv), B = parse(cv);
    if (!A || !B) return A ? lv : B ? cv : (newerLocal ? lv : cv);
    var out = Object.assign({}, newerLocal ? A : B);
    out.u = Object.assign({}, (newerLocal ? A : B).u);
    Object.keys(A.u).concat(Object.keys(B.u)).filter(function (k, i, all) { return all.indexOf(k) === i; }).forEach(function (k) {
      var a = A.u[k], b = B.u[k], m;
      if (!obj(a) || !obj(b)) m = obj(a) ? a : obj(b) ? b : (newerLocal ? a : b);
      else {
        var at = num(a.t) ? a.t : 0, bt = num(b.t) ? b.t : 0, aNew = at === bt ? newerLocal : at > bt;
        m = Object.assign({}, aNew ? b : a, aNew ? a : b);
        ['done', 'firstOk', 'sets', 't'].forEach(function (f) {
          if (num(a[f]) || num(b[f])) m[f] = num(a[f]) && num(b[f]) ? Math.max(a[f], b[f]) : num(a[f]) ? a[f] : b[f];
        });
      }
      Object.defineProperty(out.u, k, { value: m, enumerable: true, writable: true, configurable: true });
    });
    return JSON.stringify(out);
  }

  // returns merged string value (or null if both missing)
  function mergeValue(key, lv, lt, cv, ct) {
    if (lv == null) return cv; if (cv == null) return lv; if (lv === cv) return lv;
    if (key === 'ks:hub:stars') return mergeStars(lv, cv);
    if (key === 'ks:math:typed-stats') return mergeTyped(lv, cv, lt >= ct);
    if (key === 'ks:log:daily') return mergeDailyLog(lv, cv);
    if (key === 'ks:log:radar') return mergeRadar(lv, cv);
    var sub = split(key) ? split(key)[1] : key, newerLocal = lt >= ct;
    if (key.indexOf(PFX + 'speaking:') === 0) { var sm = speakMerge(sub, lv, lt, cv, ct); if (sm != null) return sm; }
    if (sub === 'mistakes' || /-xb$/.test(sub)) {  // my-mistakes list / explain-it-back notes: per item, the newer entry (t) wins
      var ma = J(lv, {}), mb = J(cv, {}), mo = {};
      Object.keys(ma).concat(Object.keys(mb)).forEach(function (k) { var x = ma[k], y = mb[k]; mo[k] = !x ? y : !y ? x : ((+y.t || 0) > (+x.t || 0) ? y : x); });
      return JSON.stringify(mo);
    }
    if (/-(read|learn)$/.test(sub) || sub === 'drills') {  // lessons/sections/drills done: union
      var a = J(lv, {}), b = J(cv, {}), o = {};
      Object.keys(a).concat(Object.keys(b)).forEach(function (k) { o[k] = !!(a[k] || b[k]); });
      return JSON.stringify(o);
    }
    if (/-lchk$/.test(sub)) {                      // learn check-questions: max (correct anywhere stays correct)
      var a2 = J(lv, {}), b2 = J(cv, {}), o2 = {};
      Object.keys(a2).concat(Object.keys(b2)).forEach(function (k) { o2[k] = Math.max(+a2[k] || 0, +b2[k] || 0); });
      return JSON.stringify(o2);
    }
    if (/-quiz$/.test(sub)) return JSON.stringify(mergeAttempts(J(lv, []), J(cv, []), 30));
    if (/^exam-/.test(sub)) return JSON.stringify(mergeAttempts(J(lv, []), J(cv, []), 20));
    if (/-cards$/.test(sub)) {                     // flashcards: newer side wins per card; a reset ({}) wins outright
      var nw = J(newerLocal ? lv : cv, {}), od = J(newerLocal ? cv : lv, {});
      if (!Object.keys(nw).length) return '{}';
      var o3 = {}; Object.keys(od).forEach(function (k) { o3[k] = od[k]; }); Object.keys(nw).forEach(function (k) { o3[k] = nw[k]; });
      return JSON.stringify(o3);
    }
    if (/-wrong$/.test(sub)) {                     // quiz questions to review: union, so a question missed on either device is never lost
      var w1 = J(lv, []), w2 = J(cv, []);
      if (Array.isArray(w1) && Array.isArray(w2)) { var wo = w1.slice(); w2.forEach(function (x) { if (wo.indexOf(x) < 0) wo.push(x); }); return JSON.stringify(wo); }
    }
    if (sub === 'ready') return mergeReady(lv, cv); // answer log (first attempts + repeat events): union, nothing dropped
    return newerLocal ? lv : cv;                   // totals (tot-*), anything else: newest wins
  }
  KS._mergeValue = mergeValue;                   // exposed for tests
  KS.speakMerge = function (key, lv, cv) { return mergeValue(key, lv, 0, cv, 0); };

  // ---- Lightweight daily activity + radar + active-study-time logger ----
  function readDaily() { return J(LS.getItem('ks:log:daily'), {}); }
  function writeDaily(log) {
    var keys = Object.keys(log).filter(function (d) { return /^\d{4}-\d{2}-\d{2}$/.test(d); }).sort().slice(-366);
    var trimmed = {}; keys.forEach(function (d) { trimmed[d] = log[d]; });
    LS.setItem('ks:log:daily', JSON.stringify(trimmed));
  }
  function ensureDay(log, d) {
    if (!log[d]) log[d] = { sec: {}, secDev: {}, stars: 0, items: [], scores: [] };
    if (!log[d].sec) log[d].sec = {};
    if (!log[d].secDev) log[d].secDev = {};
    if (!Array.isArray(log[d].items)) log[d].items = [];
    if (!Array.isArray(log[d].scores)) log[d].scores = [];
    return log[d];
  }

  function logDailyItem(item, nowTs) {
    var ts = nowTs || Date.now(), d = mytDate(ts);
    var log = readDaily(), day = ensureDay(log, d);
    item.ts = item.ts || ts;
    day.items.push(item);
    if (day.items.length > 200) day.items = day.items.slice(-200);
    writeDaily(log);
  }
  function logDailyScore(sc, nowTs) {
    var ts = nowTs || Date.now(), d = mytDate(ts);
    var log = readDaily(), day = ensureDay(log, d);
    sc.ts = sc.ts || ts;
    day.scores.push(sc);
    if (day.scores.length > 100) day.scores = day.scores.slice(-100);
    writeDaily(log);
  }
  function addDailyStars(delta, nowTs) {
    if (!(delta > 0)) return;
    var ts = nowTs || Date.now(), d = mytDate(ts);
    var log = readDaily(), day = ensureDay(log, d);
    day.stars = (+day.stars || 0) + delta;
    writeDaily(log);
  }
  KS.addDailyStars = addDailyStars;

  function logRadarHit(subj, unitId, qtype, ok) {
    if (!subj || (qtype !== 'obj' && qtype !== 'struct')) return;
    var r = J(LS.getItem('ks:log:radar'), { dev: {}, s: {} });
    if (!r.dev) r.dev = {};
    var dev = getDevId();
    if (!r.dev[dev]) r.dev[dev] = {};
    if (!r.dev[dev][subj]) r.dev[dev][subj] = { obj: { ok: 0, tot: 0 }, struct: { ok: 0, tot: 0 }, units: {} };
    var sd = r.dev[dev][subj];
    sd[qtype].tot++; if (ok) sd[qtype].ok++;
    if (unitId) {
      if (!sd.units[unitId]) sd.units[unitId] = { obj: { ok: 0, tot: 0 }, struct: { ok: 0, tot: 0 } };
      sd.units[unitId][qtype].tot++; if (ok) sd.units[unitId][qtype].ok++;
    }
    // Recompute aggregate r.s
    r.s = {};
    Object.keys(r.dev).forEach(function (dv) {
      Object.keys(r.dev[dv]).forEach(function (s) {
        if (!r.s[s]) r.s[s] = { obj: { ok: 0, tot: 0 }, struct: { ok: 0, tot: 0 }, units: {} };
        var src = r.dev[dv][s], dst = r.s[s];
        dst.obj.ok += src.obj.ok; dst.obj.tot += src.obj.tot;
        dst.struct.ok += src.struct.ok; dst.struct.tot += src.struct.tot;
        Object.keys(src.units || {}).forEach(function (u) {
          if (!dst.units[u]) dst.units[u] = { obj: { ok: 0, tot: 0 }, struct: { ok: 0, tot: 0 } };
          dst.units[u].obj.ok += src.units[u].obj.ok; dst.units[u].obj.tot += src.units[u].obj.tot;
          dst.units[u].struct.ok += src.units[u].struct.ok; dst.units[u].struct.tot += src.units[u].struct.tot;
        });
      });
    });
    LS.setItem('ks:log:radar', JSON.stringify(r));
  }
  KS.logRadarHit = logRadarHit;

  // Automatically log completions & scores when existing subject keys are written
  function onSubjectWrite(k, prevStr, nextStr) {
    var p = split(k); if (!p) return;
    var subj = p[0], sub = p[1];
    if (!subj || subj === 'hub' || subj === 'log' || subj === 'speaking' || subj.charAt(0) === '_' || isForeign(subj)) return;
    var m;
    if ((m = sub.match(/^unit-([^-]+)-learn$/))) {
      var prev = J(prevStr, {}), next = J(nextStr, {});
      Object.keys(next).forEach(function (lk) {
        if (next[lk] && !prev[lk]) logDailyItem({ s: subj, u: m[1], t: 'learn', k: lk });
      });
    } else if ((m = sub.match(/^unit-([^-]+)-read$/))) {
      var prevR = J(prevStr, {}), nextR = J(nextStr, {});
      Object.keys(nextR).forEach(function (rk) {
        if (nextR[rk] && !prevR[rk]) logDailyItem({ s: subj, u: m[1], t: 'notes', k: rk });
      });
    } else if ((m = sub.match(/^unit-([^-]+)-quiz$/))) {
      var prevQ = J(prevStr, []), nextQ = J(nextStr, []);
      if (Array.isArray(nextQ) && nextQ.length > (Array.isArray(prevQ) ? prevQ.length : 0)) {
        var last = nextQ[nextQ.length - 1];
        if (last && last.n) {
          var pct = Math.round(100 * last.s / last.n);
          logDailyItem({ s: subj, u: m[1], t: 'quiz', p: pct, sc: last.s, n: last.n, ts: last.ts });
          logDailyScore({ s: subj, u: m[1], k: 'quiz', sc: last.s, n: last.n, p: pct, ts: last.ts });
        }
      }
    } else if ((m = sub.match(/^exam-(.+)$/))) {
      var prevE = J(prevStr, []), nextE = J(nextStr, []);
      if (Array.isArray(nextE) && nextE.length > (Array.isArray(prevE) ? prevE.length : 0)) {
        var lastE = nextE[nextE.length - 1];
        if (lastE && lastE.n) {
          var pctE = lastE.p != null ? lastE.p : Math.round(100 * lastE.t / lastE.n);
          logDailyItem({ s: subj, u: m[1], t: 'exam', p: pctE, sc: lastE.t, n: lastE.n, ts: lastE.ts });
          logDailyScore({ s: subj, u: m[1], k: 'exam', sc: lastE.t, n: lastE.n, p: pctE, ts: lastE.ts });
        }
      }
    } else if (sub === 'mistakes') {
      var prevM = J(prevStr, {}), nextM = J(nextStr, {});
      Object.keys(nextM).forEach(function (qid) {
        if (nextM[qid] && nextM[qid].d && !(prevM[qid] && prevM[qid].d)) {
          logDailyItem({ s: subj, u: (nextM[qid].s || ''), t: 'mistake-clear', k: qid });
        }
      });
    } else if (sub === 'drills') {
      var prevD = J(prevStr, {}), nextD = J(nextStr, {});
      Object.keys(nextD).forEach(function (did) {
        if (nextD[did] && !prevD[did]) logDailyItem({ s: subj, u: '', t: 'drill', k: did });
      });
    }
  }

  // ---- Active study time tracker (ticks ONLY when visible AND interacted within last 60s) ----
  var IDLE_MS = 60000;
  var lastInteract = Date.now(), pendingSec = 0, pendingDate = mytDate();
  function markActive(now) { lastInteract = now == null ? Date.now() : now; }
  ['pointerdown', 'click', 'keydown', 'scroll', 'touchstart', 'input'].forEach(function (ev) {
    window.addEventListener(ev, function () { markActive(); }, { passive: true, capture: true });
  });
  function detectSubjectFromPath() {
    var segs = (location.pathname || '').split('/').filter(Boolean);
    for (var i = segs.length - 1; i >= 0; i--) {
      var seg = segs[i];
      if (/\.html?$/i.test(seg)) continue;
      if (seg === 'study-hub' || seg === 'keira-science' || seg === 'hub' || seg === 'log' || seg === 'relay') continue;
      return /phonics/i.test(seg) ? null : seg.toLowerCase();
    }
    return null;
  }
  function currentStudySubject() {
    var s = window.KS_SUBJECT;
    if (s && s !== 'hub' && s !== 'log' && s.charAt(0) !== '_' && !isForeign(s)) return s;
    return detectSubjectFromPath();
  }
  KS.detectSubject = currentStudySubject;
  function timerTick(now) {
    var s = currentStudySubject(); if (!s) return false;
    var t = now == null ? Date.now() : now;
    if (document.visibilityState !== 'visible') return false;
    if (t - lastInteract > IDLE_MS) return false;
    var d = mytDate(t);
    if (d !== pendingDate && pendingSec > 0) flushActiveTime();
    pendingDate = d;
    pendingSec += 1;
    if (pendingSec >= 15) flushActiveTime();
    return true;
  }
  function flushActiveTime() {
    var s = currentStudySubject();
    if (!s || pendingSec <= 0) return;
    var add = pendingSec, d = pendingDate;
    pendingSec = 0;
    var log = readDaily(), day = ensureDay(log, d), dev = getDevId();
    if (!day.secDev[dev]) day.secDev[dev] = {};
    day.secDev[dev][s] = (+day.secDev[dev][s] || 0) + add;
    var sum = 0;
    Object.keys(day.secDev).forEach(function (dv) { sum += (+(day.secDev[dv] && day.secDev[dv][s]) || 0); });
    day.sec[s] = Math.max(+day.sec[s] || 0, sum);
    writeDaily(log);
  }
  setInterval(function () { timerTick(); }, 1000);
  KS._timer = { tick: timerTick, markActive: markActive, flush: flushActiveTime, getPending: function () { return pendingSec; }, IDLE_MS: IDLE_MS };

  function pullAndMerge() {
    return fb.get(fb.ref(fb.db, 'users/' + KS.user.uid + '/kv')).then(function (snap) {
      var cloud = snap.val() || {}, ts = tsMap(), all = {}, changedLocal = [], upd = {};
      Object.keys(cloud).forEach(function (s) {
        if (isForeign(dec(s))) return;   // leave other apps' data in the cloud untouched
        var o = cloud[s] || {}; Object.keys(o).forEach(function (k) { all[PFX + dec(s) + ':' + dec(k)] = o[k]; });
      });
      for (var i = 0; i < LS.length; i++) { var k = LS.key(i); if (isData(k) && !(k in all)) all[k] = null; }
      Object.keys(all).forEach(function (k) {
        var c = all[k], lv = LS.getItem(k), lt = ts[k] || 0, cv = c ? c.v : null, ct = c ? (c.t || 0) : 0;
        var m = mergeValue(k, lv, lt, cv, ct);
        if (m == null) return;
        var t = Math.max(lt, ct, 1);
        if (m !== lv) { rawSet.call(LS, k, m); ts[k] = t; changedLocal.push(k); }
        if (m !== cv) upd[cloudPath(k)] = { v: m, t: m === lv ? (lt || t) : t };
      });
      rawSet.call(LS, 'ks:_ts', JSON.stringify(ts));
      var w = Object.keys(upd).length ? fb.update(fb.ref(fb.db, 'users/' + KS.user.uid + '/kv'), upd) : Promise.resolve();
      return w.then(function () { return changedLocal; });
    });
  }

  function afterSync(changed) {
    setUI('on');
    try { window.dispatchEvent(new CustomEvent('ks-synced', { detail: { changed: changed } })); } catch (e) {}
    if (!changed.length || window.KS_NO_RELOAD) return;
    var flag = 'ks-reloaded:' + location.pathname;
    if (!interacted && Date.now() - loadedAt < 10000 && !sessionStorage.getItem(flag)) {
      try { sessionStorage.setItem(flag, '1'); } catch (e) {}
      location.reload();
    } else banner();
  }

  // ---- Firebase lazy loading ----
  var loading = null, signingIn = false;
  function loadFirebase() {
    if (loading) return loading;
    loading = Promise.all([import(SDK + 'firebase-app.js'), import(SDK + 'firebase-auth.js'), import(SDK + 'firebase-database.js')])
      .then(function (m) {
        var app;
        try { app = m[0].getApp('keira'); } catch (e0) { app = m[0].initializeApp(CFG, 'keira'); }
        var A = m[1], auth;
        try {
          auth = A.initializeAuth(app, {
            persistence: [A.indexedDBLocalPersistence, A.browserLocalPersistence],
            popupRedirectResolver: A.browserPopupRedirectResolver
          });
        } catch (e1) { auth = A.getAuth(app); }
        var ready = function () { return auth.authStateReady ? auth.authStateReady().catch(function () {}) : Promise.resolve(); };
        fb = { A: m[1], D: m[2], auth: auth, db: m[2].getDatabase(app), ref: m[2].ref, get: m[2].get, update: m[2].update };
        m[1].onAuthStateChanged(auth, function (u) {
          KS.user = u;
          if (u) {
            rawSet.call(LS, 'ks:_auth', '1');
            setUI('busy');
            pullAndMerge().then(afterSync).then(flush).catch(function (e) { setUI('err', e); });
          } else {
            // A null user before the persisted session is restored is not a sign-out: wait for authStateReady().
            ready().then(function () { if (!auth.currentUser && !signingIn) setUI('out'); });
          }
        });
        return fb;
      });
    loading.catch(function () { loading = null; });
    return loading;
  }
  function signIn() {
    setUI('busy'); signingIn = true;
    loadFirebase().then(function () {
      var p = new fb.A.GoogleAuthProvider(); p.setCustomParameters({ prompt: 'select_account' });
      return fb.A.signInWithPopup(fb.auth, p).catch(function (e) {
        var c = e && e.code || '';
        if (/popup-blocked|operation-not-supported/.test(c)) return fb.A.signInWithRedirect(fb.auth, p);
        if (/popup-closed-by-user|cancelled-popup/.test(c)) { setUI('out'); return; }
        throw e;
      });
    }).catch(function (e) { setUI(navigator.onLine === false ? 'offline' : 'err', e); })
      .then(function () { signingIn = false; if (!KS.user && KS.state === 'busy') setUI('out'); });
  }
  function signOut() { flushActiveTime(); flush(); if (fb) fb.A.signOut(fb.auth).then(function () { rawSet.call(LS, 'ks:_auth', '0'); setUI('out'); }); }
  KS.signIn = signIn; KS.signOut = signOut; KS.flush = flush;
  KS.readPrivate = function (name) {
    if (!fb || !KS.user) return Promise.reject(new Error('signed-out'));
    return fb.get(fb.ref(fb.db, 'users/' + KS.user.uid + '/private/' + enc(name))).then(function (s) { return s.val(); });
  };
  KS.writePrivate = function (name, val) {
    if (!fb || !KS.user) return Promise.reject(new Error('signed-out'));
    var u = {}; u[enc(name)] = val == null ? null : val;
    return fb.update(fb.ref(fb.db, 'users/' + KS.user.uid + '/private'), u);
  };

  // ---- header widget ----
  var box;
  var CSS = '.ks-auth{display:flex;justify-content:flex-end;align-items:center;gap:6px;flex-wrap:wrap;margin:0 0 8px;font-size:13px}' +
    '.ks-auth button,.ks-auth a{font:inherit;font-size:13px;border:0;border-radius:999px;padding:4px 12px;cursor:pointer;background:rgba(255,255,255,.92);color:#234;text-decoration:none}' +
    '.ks-auth .ks-st{background:rgba(255,255,255,.22);color:inherit;border-radius:999px;padding:4px 10px}' +
    '.ks-ban{position:fixed;left:50%;bottom:16px;transform:translateX(-50%);background:#234;color:#fff;border-radius:14px;padding:10px 14px;z-index:99;box-shadow:0 4px 14px rgba(0,0,0,.25);font-size:14px}' +
    '.ks-ban button{margin-left:10px;font:inherit;border:0;border-radius:10px;padding:4px 10px;cursor:pointer}' +
    '@media print{.ks-auth,.ks-ban{display:none}}';
  function el(tag, attrs, text) { var e = document.createElement(tag); for (var a in attrs) e.setAttribute(a, attrs[a]); if (text) e.textContent = text; return e; }
  function setUI(state, err) {
    KS.state = state; if (err) { KS.lastError = String(err && (err.code || err.message) || err); }
    if (!box) return;
    box.innerHTML = '';
    if (state === 'file') {
      box.appendChild(el('a', { href: SITE, target: '_blank', rel: 'noopener', title: '在网上版登录，进度可在不同设备同步 Sign in on the website to sync progress across devices' }, '☁ 网上版可登录同步 Sign in on the website'));
    } else if (state === 'on' || state === 'busy') {
      var n = KS.user ? (KS.user.displayName || KS.user.email || '').split(' ')[0] : '';
      box.appendChild(el('span', { 'class': 'ks-st', title: KS.user ? (KS.user.email || '') : '' }, state === 'busy' ? '⏳ 同步中 Syncing…' : '☁ 已同步 Synced' + (n ? ' · ' + n : '')));
      if (KS.user) { var o = el('button', { type: 'button', 'class': 'ks-out' }, '登出 Sign out'); o.onclick = signOut; box.appendChild(o); }
    } else {
      if (state === 'err') box.appendChild(el('span', { 'class': 'ks-st', title: KS.lastError || '' }, '⚠ 同步失败 Sync failed'));
      if (state === 'offline') box.appendChild(el('span', { 'class': 'ks-st' }, '📴 离线 Offline · 进度存在本机 saved on this device'));
      var b = el('button', { type: 'button', 'class': 'ks-in', title: '登录后进度会存到云端，换设备也能继续 Sign in to keep progress across devices' }, '🔑 用 Google 登录 Sign in with Google');
      b.onclick = signIn; box.appendChild(b);
    }
  }
  function banner() {
    if (document.querySelector('.ks-ban')) return;
    var d = el('div', { 'class': 'ks-ban' }, '☁ 已载入其他设备的进度 Progress from your other devices is loaded.');
    var b = el('button', { type: 'button' }, '刷新 Refresh'); b.onclick = function () { location.reload(); };
    d.appendChild(b); document.body.appendChild(d);
  }
  function loadUx() {
    if (window.__KS_UX_LOADED) return;
    window.__KS_UX_LOADED = true;
    var s = document.createElement('script');
    s.src = SELF_SRC ? SELF_SRC.replace(/sync\.js(\?.*)?$/, 'hub-ux.js$1') : 'hub-ux.js';
    s.defer = true;
    document.head.appendChild(s);
  }
  function init() {
    var st = el('style'); st.textContent = CSS; document.head.appendChild(st);
    var h = document.querySelector('header');
    box = el('div', { 'class': 'ks-auth', id: 'ks-auth' });
    if (h) h.insertBefore(box, h.firstChild); else { box.style.cssText = 'position:fixed;top:6px;right:8px;z-index:50'; document.body.appendChild(box); }
    if (!/^https?:$/.test(location.protocol)) { setUI('file'); return; }
    // Always restore any persisted Firebase session on startup (no ks:_auth gate).
    if (LS.getItem('ks:_auth') === '1') setUI('busy'); else setUI('out');
    loadFirebase().catch(function (e) {
      if (navigator.onLine === false) setUI('offline');
      else if (LS.getItem('ks:_auth') === '1') setUI('err', e);
      else setUI('out');
    });
  }
  // ---- shared answer log: ks:<subject>:ready (additive; never changes existing keys or KSM behaviour) ----
  // Records the first logged attempt on each question id and later attempts as separate events.
  // Exposure of a first logged attempt: "a" ambiguous (id shared by different questions), "r" repeat (missed before
  // logging began), "n" new (only if the page marks the id in window.KS_READY_NEW), otherwise "u" unknown.
  // An "unknown" first logged attempt is NOT a known first-ever try.
  (function () {
    var AMBIG = {
      science: { q0rpuvy3: 1, q17k69bk: 1 },
      math: { q0oin42o: 1, q059bihn: 1, q1s1y2wx: 1 },
      chinese: { q0gz8c0k: 1 },
      sejarah: { q04fmeyq: 1 }
    };
    var subj = window.KS_SUBJECT;
    if (!subj || subj === 'hub' || subj === 'log' || subj.charAt(0) === '_' || isForeign(subj)) return;
    var RK = PFX + subj + ':ready';
    var seq = 0, evSeq = 0;
    var LOG_NONCE = Date.now().toString(36) + '-' + (window.performance && performance.now ? Math.floor(performance.now() * 1000) : 0).toString(36);

    function readReady() { var v = LS.getItem(RK); return v == null ? null : readyNorm(J(v, null)); }
    function unitQuizIds() {                     // ids by quiz position, only if this page carries its own unit quiz data
      try {
        var el = document.getElementById('data'); if (!el) return null;
        var d = JSON.parse(el.textContent); if (!d || !d.id || !Array.isArray(d.quiz)) return null;
        return { unit: String(d.id), ids: d.quiz.map(function (q) { return q && q.id; }) };
      } catch (e) { return null; }
    }
    function resolveWrong(o) {                   // turn stored wrong-list positions into ids when this unit's data is here
      var uq = unitQuizIds(); if (!uq || !o.w[uq.unit]) return;
      o.w[uq.unit].forEach(function (i) {
        var id = uq.ids[i]; if (!id) return;
        o.b[id] = 1;
        var fr = o.f[id]; if (fr && fr[3] === 'u') fr[3] = 'r';   // earlier miss found: first logged attempt was a repeat
      });
      delete o.w[uq.unit];
    }
    function snapshot(o) {                       // ids missed before logging began: mistakes list + unit wrong lists
      var pfx = PFX + subj + ':', uq = unitQuizIds();
      var m = J(LS.getItem(pfx + 'mistakes'), {});
      if (m && typeof m === 'object') Object.keys(m).forEach(function (id) { if (m[id]) o.b[id] = 1; });
      for (var i = 0; i < LS.length; i++) {
        var k = LS.key(i); if (!k || k.indexOf(pfx + 'unit-') !== 0 || !/-wrong$/.test(k)) continue;
        var unit = k.slice((pfx + 'unit-').length, -'-wrong'.length);
        var arr = J(LS.getItem(k), []); if (!Array.isArray(arr)) continue;
        arr.forEach(function (n) {
          n = Number(n); if (!(n >= 0 && n === Math.floor(n))) return;
          if (uq && uq.unit === unit) { if (uq.ids[n]) o.b[uq.ids[n]] = 1; }
          else { var cur = o.w[unit] || (o.w[unit] = []); if (cur.indexOf(n) < 0) cur.push(n); }
        });
      }
    }
    function save(o) {
      var cur = LS.getItem(RK), curW = cur == null ? {} : readyNorm(J(cur, null)).w;
      var merged = cur == null ? JSON.stringify(o) : mergeReady(cur, JSON.stringify(o));   // never drop what another tab wrote
      if (merged !== cur) {
        var mo = readyNorm(J(merged, null)), drop = false;
        Object.keys(mo.w).forEach(function (u) { if (!(u in o.w) && (u in curW)) { delete mo.w[u]; drop = true; } });   // unit resolved here: do not bring its positions back
        LS.setItem(RK, drop ? JSON.stringify(mo) : merged);
      }
    }
    function initLog() {
      var o = readReady();
      if (o && o.s) { if (Object.keys(o.w).length) { resolveWrong(o); save(o); } return; }
      o = o || readyNorm(null);
      o.s = Date.now();
      snapshot(o);
      resolveWrong(o);
      save(o);
    }
    function exposure(o, id, src) {
      if (AMBIG[subj] && AMBIG[subj][id]) return 'a';
      if (o.b[id]) return 'r';
      var fresh = window.KS_READY_NEW;
      if (fresh && typeof fresh === 'object' && fresh[id]) return 'n';
      if (typeof src === 'string' && src.indexOf('new:') === 0) return 'n';
      return 'u';
    }
    // Explicit logging for answers that do not go through KSM.mark (7-day check, mini-drill top-ups, 7+ day topic reviews).
    // kind: 'rem7' | 'drill' | 'topic7' | 'due'. first: true when this is the first try on that question in this review.
    KS.readyLog = function (id, ok, src, kind, first, unit, gap) {
      try {
        if (id == null || id === '') return;
        id = String(id);
        var o = readReady();
        if (!o || !o.s) { initLog(); o = readReady() || readyNorm(null); }
        resolveWrong(o);
        var t = Date.now(); src = src == null ? '' : String(src);
        if (!o.f[id]) o.f[id] = [ok ? 1 : 0, t, src, exposure(o, id, src)];
        seq++;
        var ev = [id, ok ? 1 : 0, t, src, String(kind || ''), first ? 1 : 0];
        if (unit != null) ev.push(+unit || 0);
        if (gap != null) ev.push(Math.floor(+gap || 0));
        o.e[getDevId() + '-' + t.toString(36) + '-' + seq.toString(36) + '-' + (++evSeq).toString(36) + '-' + LOG_NONCE] = ev;
        save(o);
      } catch (e) {}
    };
    KS.readyRead = function () { try { return readReady(); } catch (e) { return null; } };

    function logAttempt(id, ok, src) {
      if (id == null || id === '') return;
      id = String(id);
      var o = readReady();
      if (!o || !o.s) { initLog(); o = readReady() || readyNorm(null); }
      resolveWrong(o);
      var t = Date.now(); src = src == null ? '' : String(src);
      if (!o.f[id]) {
        o.f[id] = [ok ? 1 : 0, t, src, exposure(o, id, src)];
      } else {
        seq++;
        o.e[getDevId() + '-' + t.toString(36) + '-' + seq.toString(36) + '-' + (++evSeq).toString(36) + '-' + LOG_NONCE] = [id, ok ? 1 : 0, t, src];   // no Math.random: must not disturb page shuffles
      }
      save(o);
    }

    // Other tabs: if another tab wrote this key, keep the union of the old and new copies.
    window.addEventListener('storage', function (ev) {
      try {
        if (!ev || ev.key !== RK || ev.newValue == null) return;
        var u = mergeReady(ev.oldValue, ev.newValue);
        if (u !== LS.getItem(RK)) LS.setItem(RK, u);
      } catch (e) {}
    });

    try { initLog(); } catch (e) {}

    // Wrap KSM.mark once, after the page has defined KSM (deferred script runs after page parsing).
    var ksm = window.KSM;
    if (!ksm || typeof ksm.mark !== 'function' || ksm.mark.__ksReady) return;
    var orig = ksm.mark;
    var wrapped = function () {
      var ret = orig.apply(this, arguments);
      try { logAttempt(arguments[0], arguments[1], arguments[2]); } catch (e) {}
      return ret;
    };
    wrapped.__ksReady = 1;
    ksm.mark = wrapped;
  })();

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();


// ---- Bundled hub-ux.js (shared Stars, Next-up cues, step strip, radar hooks) ----
/* Keira Study — Shared Star Bar, Game-Style Next-Up Cues, Per-Unit Step Strip,
   End-of-Tab Next Buttons, Gentle 3-Mistake Nudge, and Radar Hooks.
   Dynamically discovers subjects from hub DOM, URL path, and ks:<subject>:* keys
   so any future subject added to the hub stays in sync automatically. */
(function () {
  'use strict';
  var LS; try { LS = window.localStorage; LS.getItem('x'); } catch (e) { return; }
  var KS = window.KS = window.KS || {};

  // Optional bilingual labels for known subjects; any brand-new subject falls back cleanly to its slug or hub card title.
  var KNOWN_LABELS = {
    science: { zh: '科学', en: 'Science', ic: '🔬', c: '#2f7fd1' },
    math:    { zh: '数学', en: 'Mathematics', ic: '📐', c: '#e07a2f' },
    chinese: { zh: '华文', en: 'Chinese', ic: '📖', c: '#c84b61' },
    sejarah: { zh: '历史', en: 'History', ic: '🏛️', c: '#7a52a8' },
    english: { zh: '英文', en: 'English', ic: '📘', c: '#2a8f7b' },
    bm:      { zh: '国文', en: 'Bahasa Melayu', ic: '🇲🇾', c: '#2d7a4f' },
    malay:   { zh: '国文', en: 'Bahasa Melayu', ic: '🇲🇾', c: '#2d7a4f' },
    moral:   { zh: '道德', en: 'Moral Education', ic: '💛', c: '#c78a1e' },
    rbt:     { zh: '设计与工艺', en: 'RBT', ic: '🛠️', c: '#5b6d82' }
  };

  // Default unit catalog for the 4 live subjects (future subjects auto-discover from their index.html DOM + localStorage)
  var DEFAULT_UNITS = {
    science: [
      { id: 'U1', file: 'unit01-science-skills.html', exam: 'exam-unit01.html', zh: '单元 1：科学技能', en: 'Unit 1: Scientific Skills', rn: 6, ln: 6, kn: 54 },
      { id: 'U2', file: 'unit02-humans.html', exam: 'exam-unit02.html', zh: '单元 2：人类', en: 'Unit 2: Humans', rn: 4, ln: 4, kn: 54 },
      { id: 'U3', file: 'unit03-animals.html', exam: 'exam-unit03.html', zh: '单元 3：动物', en: 'Unit 3: Animals', rn: 3, ln: 3, kn: 54 },
      { id: 'U4', file: 'unit04-plants.html', exam: 'exam-unit04.html', zh: '单元 4：植物', en: 'Unit 4: Plants', rn: 2, ln: 2, kn: 52 },
      { id: 'U5', file: 'unit05-electricity.html', exam: 'exam-unit05.html', zh: '单元 5：电', en: 'Unit 5: Electricity', rn: 3, ln: 3, kn: 58 },
      { id: 'U6', file: 'unit06-heat.html', exam: 'exam-unit06.html', zh: '单元 6：热', en: 'Unit 6: Heat', rn: 2, ln: 2, kn: 58 },
      { id: 'U7', file: 'unit07-rusting.html', exam: 'exam-unit07.html', zh: '单元 7：生锈', en: 'Unit 7: Rusting', rn: 2, ln: 2, kn: 57 },
      { id: 'U8', file: 'unit08-matter.html', exam: 'exam-unit08.html', zh: '单元 8：物质', en: 'Unit 8: Matter', rn: 2, ln: 2, kn: 57 },
      { id: 'U9', file: 'unit09-moon-and-constellations.html', exam: 'exam-unit09.html', zh: '单元 9：月相和星座', en: 'Unit 9: Moon & Constellations', rn: 2, ln: 2, kn: 57 },
      { id: 'U10', file: 'unit10-machines.html', exam: 'exam-unit10.html', zh: '单元 10：机械', en: 'Unit 10: Machines', rn: 2, ln: 2, kn: 52 }
    ],
    math: [
      { id: 'U1', file: 'unit01-whole-numbers.html', exam: 'exam-unit01.html', zh: '单元 1：整数与运算', en: 'Unit 1: Whole Numbers', rn: 6, ln: 6, kn: 50 },
      { id: 'U2', file: 'unit02-fractions-decimals-percentages.html', exam: 'exam-unit02.html', zh: '单元 2：分数、小数与百分比', en: 'Unit 2: Fractions, Decimals & %', rn: 5, ln: 5, kn: 50 },
      { id: 'U3', file: 'unit03-money.html', exam: 'exam-unit03.html', zh: '单元 3：钱币', en: 'Unit 3: Money', rn: 5, ln: 5, kn: 50 },
      { id: 'U4', file: 'unit04-time.html', exam: 'exam-unit04.html', zh: '单元 4：时间与时刻', en: 'Unit 4: Time', rn: 4, ln: 4, kn: 50 },
      { id: 'U5', file: 'unit05-measurement.html', exam: 'exam-unit05.html', zh: '单元 5：度量衡', en: 'Unit 5: Measurement', rn: 4, ln: 4, kn: 50 },
      { id: 'U6', file: 'unit06-space.html', exam: 'exam-unit06.html', zh: '单元 6：空间', en: 'Unit 6: Space', rn: 5, ln: 5, kn: 50 },
      { id: 'U7', file: 'unit07-coordinates-ratio-proportion.html', exam: 'exam-unit07.html', zh: '单元 7：坐标、比与比例', en: 'Unit 7: Coordinates & Ratio', rn: 4, ln: 4, kn: 50 },
      { id: 'U8', file: 'unit08-data-handling.html', exam: 'exam-unit08.html', zh: '单元 8：数据处理', en: 'Unit 8: Data Handling', rn: 4, ln: 4, kn: 50 }
    ],
    chinese: [
      { id: 'U1', file: 'unit01-growing-up.html', exam: 'exam-unit01.html', zh: '单元 1：蜕变之旅', en: 'Unit 1: Growing Up', rn: 7, ln: 7, kn: 58 },
      { id: 'U2', file: 'unit02-harmony.html', exam: 'exam-unit02.html', zh: '单元 2：和谐之旅', en: 'Unit 2: Harmony', rn: 7, ln: 7, kn: 58 },
      { id: 'U3', file: 'unit03-knowledge.html', exam: 'exam-unit03.html', zh: '单元 3：知性之旅', en: 'Unit 3: Knowledge', rn: 7, ln: 7, kn: 62 },
      { id: 'U4', file: 'unit04-lasting-ideas.html', exam: 'exam-unit04.html', zh: '单元 4：永恒之旅', en: 'Unit 4: Lasting Ideas', rn: 7, ln: 7, kn: 64 },
      { id: 'U5', file: 'unit05-composition.html', exam: 'exam-unit05.html', zh: '单元 5：写作', en: 'Unit 5: Composition', rn: 7, ln: 7, kn: 53 },
      { id: 'U6', file: 'unit06-comprehension.html', exam: 'exam-unit06.html', zh: '单元 6：理解与语文知识', en: 'Unit 6: Comprehension', rn: 8, ln: 8, kn: 64 }
    ],
    sejarah: [
      { id: 'u01', file: 'unit01-monarchy.html', exam: 'exam-unit01.html', zh: '单元 1：君主制度', en: 'Unit 1: The Monarchy', rn: 5, ln: 5, kn: 50 },
      { id: 'u02', file: 'unit02-islam.html', exam: 'exam-unit02.html', zh: '单元 2：伊斯兰教', en: 'Unit 2: Islam', rn: 5, ln: 5, kn: 50 },
      { id: 'u03', file: 'unit03-malay-language.html', exam: 'exam-unit03.html', zh: '单元 3：马来语', en: 'Unit 3: Malay Language', rn: 4, ln: 4, kn: 48 },
      { id: 'u04', file: 'unit04-colonial-rule.html', exam: 'exam-unit04.html', zh: '单元 4：外来势力与殖民统治', en: 'Unit 4: Colonial Rule', rn: 5, ln: 5, kn: 52 },
      { id: 'u05', file: 'unit05-local-heroes.html', exam: 'exam-unit05.html', zh: '单元 5：地方英雄', en: 'Unit 5: Local Heroes', rn: 5, ln: 5, kn: 51 },
      { id: 'u06', file: 'unit06-independence.html', exam: 'exam-unit06.html', zh: '单元 6：国家独立', en: 'Unit 6: Independence', rn: 5, ln: 5, kn: 50 },
      { id: 'u07', file: 'unit07-agong.html', exam: 'exam-unit07.html', zh: '单元 7：国家元首', en: 'Unit 7: Yang di-Pertuan Agong', rn: 5, ln: 5, kn: 50 },
      { id: 'u08', file: 'unit08-coat-of-arms.html', exam: 'exam-unit08.html', zh: '单元 8：国徽', en: 'Unit 8: Coat of Arms', rn: 4, ln: 4, kn: 49 },
      { id: 'u09', file: 'unit09-flag.html', exam: 'exam-unit09.html', zh: '单元 9：国旗', en: 'Unit 9: National Flag', rn: 5, ln: 5, kn: 50 },
      { id: 'u10', file: 'unit10-anthem.html', exam: 'exam-unit10.html', zh: '单元 10：国歌', en: 'Unit 10: National Anthem', rn: 4, ln: 4, kn: 50 },
      { id: 'u11', file: 'unit11-national-language.html', exam: 'exam-unit11.html', zh: '单元 11：国语', en: 'Unit 11: National Language', rn: 4, ln: 4, kn: 50 },
      { id: 'u12', file: 'unit12-hibiscus.html', exam: 'exam-unit12.html', zh: '单元 12：国花', en: 'Unit 12: National Flower', rn: 4, ln: 4, kn: 50 }
    ]
  };

  function J(s, d) { try { var x = JSON.parse(s); return x == null ? d : x; } catch (e) { return d; } }
  function titleCase(s) { return s ? s.charAt(0).toUpperCase() + s.slice(1).replace(/[-_]+/g, ' ') : ''; }
  function isReservedSubj(s) { return !s || s === 'hub' || s === 'log' || s === 'speaking' || s === 'relay' || s.charAt(0) === '_' || /phonics/i.test(s); }

  function detectPage() {
    var path = location.pathname || '';
    var file = path.split('/').pop() || 'index.html';
    var subj = window.KS_SUBJECT;
    if (subj === 'hub') return { kind: 'hub', subj: null, file: file };
    if (!subj && KS.detectSubject) subj = KS.detectSubject();
    if (!subj || isReservedSubj(subj)) {
      if (document.querySelector('.pg[data-s]')) return { kind: 'hub', subj: null, file: file };
      return { kind: 'other', subj: subj || null, file: file };
    }
    if (document.getElementById('learn') && document.getElementById('notes') && document.getElementById('cards') && document.getElementById('quiz')) {
      return { kind: 'unit', subj: subj, file: file };
    }
    if (/^exam-/.test(file) && document.getElementById('pdata')) return { kind: 'exam', subj: subj, file: file };
    if (file === 'index.html' || file === '' || /\/$/.test(path)) return { kind: 'subject-home', subj: subj, file: 'index.html' };
    return { kind: 'subject-page', subj: subj, file: file };
  }

  // ---- Dynamic subject catalog discovery ----
  function readCachedCatalog() { return J(LS.getItem('ks:_catalog'), {}); }
  function saveCachedCatalog(cat) { try { LS.setItem('ks:_catalog', JSON.stringify(cat)); } catch (e) {} }

  function scanHubDomIntoCatalog() {
    var cat = readCachedCatalog(), changed = false;
    document.querySelectorAll('a.subj[href], .subj a[href]').forEach(function (a) {
      var card = a.closest('.subj');
      if (card && card.classList.contains('soon')) return;
      var href = (a.getAttribute('href') || '').replace(/^\.\//, '').replace(/\/+$/, '');
      if (!href || href.indexOf('/') >= 0 || href.indexOf('.') >= 0 || isReservedSubj(href)) return;
      var slug = href.toLowerCase();
      var zhEl = card && card.querySelector('.zh');
      var enEl = card && card.querySelector('.en');
      var zh = zhEl ? zhEl.textContent.replace(/^[^\u4e00-\u9fffA-Za-z0-9]+/, '').trim() : '';
      var en = enEl ? enEl.textContent.trim() : '';
      var prev = cat[slug] || {};
      cat[slug] = {
        zh: zh || prev.zh || (KNOWN_LABELS[slug] && KNOWN_LABELS[slug].zh) || titleCase(slug),
        en: en || prev.en || (KNOWN_LABELS[slug] && KNOWN_LABELS[slug].en) || titleCase(slug),
        ic: (KNOWN_LABELS[slug] && KNOWN_LABELS[slug].ic) || prev.ic || '📚',
        c:  (KNOWN_LABELS[slug] && KNOWN_LABELS[slug].c)  || prev.c  || '#2f7fd1'
      };
      changed = true;
    });
    if (changed) saveCachedCatalog(cat);
    return cat;
  }

  function scanSubjectHomeUnits(subj) {
    if (!subj || isReservedSubj(subj)) return;
    var seen = {}, list = [];
    document.querySelectorAll('a[href^="unit"]').forEach(function (a) {
      var href = (a.getAttribute('href') || '').split('#')[0];
      if (!/^unit\d+[^/]*\.html$/i.test(href) || seen[href]) return;
      seen[href] = 1;
      var numM = href.match(/^unit0*(\d+)/i);
      var num = numM ? parseInt(numM[1], 10) : list.length + 1;
      var txt = (a.textContent || '').replace(/\s+/g, ' ').trim();
      var zhM = txt.match(/单元[^A-Za-z]{0,20}/);
      var enM = txt.match(/Unit\s*\d+[^\u4e00-\u9fff]{0,30}/i);
      list.push({
        id: 'U' + num,
        file: href,
        exam: 'exam-unit' + ('0' + num).slice(-2) + '.html',
        zh: zhM ? zhM[0].trim() : ('单元 ' + num),
        en: enM ? enM[0].trim() : ('Unit ' + num),
        rn: 0, ln: 0, kn: 0
      });
    });
    if (list.length) {
      try { LS.setItem('ks:_units:' + subj, JSON.stringify(list)); } catch (e) {}
    }
  }

  function discoverSubjects() {
    var cat = readCachedCatalog();
    var set = {}, order = [];
    function add(s) {
      if (!s || isReservedSubj(s) || set[s]) return;
      set[s] = 1; order.push(s);
    }
    ['science', 'math', 'chinese', 'sejarah'].forEach(add);
    Object.keys(cat).forEach(add);
    // Discover ANY subject that has ks:<subject>:* keys in localStorage!
    for (var i = 0; i < LS.length; i++) {
      var k = LS.key(i);
      if (!k || k.indexOf('ks:') !== 0 || k.indexOf('ks:_') === 0) continue;
      var r = k.slice(3), idx = r.indexOf(':');
      if (idx > 0) add(r.slice(0, idx).toLowerCase());
    }
    return order.map(function (slug) {
      var c = cat[slug] || KNOWN_LABELS[slug] || {};
      return {
        slug: slug,
        zh: c.zh || titleCase(slug),
        en: c.en || titleCase(slug),
        ic: c.ic || '📚',
        c:  c.c  || '#2f7fd1'
      };
    });
  }

  function getUnitsForSubject(subj) {
    if (DEFAULT_UNITS[subj]) return DEFAULT_UNITS[subj];
    var cached = J(LS.getItem('ks:_units:' + subj), []);
    if (Array.isArray(cached) && cached.length) return cached;
    // Fallback: synthesize from ks:<subj>:unit-<id>-* keys
    var ids = {}, out = [];
    var pfx = 'ks:' + subj + ':unit-';
    for (var i = 0; i < LS.length; i++) {
      var k = LS.key(i);
      if (!k || k.indexOf(pfx) !== 0) continue;
      var rest = k.slice(pfx.length);
      var m = rest.match(/^([^-]+)-(?:learn|read|cards|quiz)$/);
      if (m && !ids[m[1]]) {
        ids[m[1]] = 1;
        out.push({ id: m[1], file: '', exam: '', zh: '单元 ' + m[1], en: 'Unit ' + m[1], rn: 0, ln: 0, kn: 0 });
      }
    }
    return out;
  }

  // ---- Shared Additive, Zero-Penalty Star Computation ----
  // Formula:
  //  +1 per Learn lesson completed
  //  +1 per unit Notes completed (all sections read)
  //  +1 per 10 flashcards mastered
  //  +1 per quiz finished (+1 bonus at 80%+)
  //  +2 per 3 My Mistakes cleared
  //  +2 per exam paper finished (+2 bonus at 80%+)
  function attemptSig(a) {
    if (!a || typeof a !== 'object') return '';
    return String(a.ts || [a.d || '', a.s != null ? a.s : a.t, a.n || '', a.p != null ? a.p : '', a.m || ''].join('|'));
  }

  function computeAndPersistStars() {
    var ledger = J(LS.getItem('ks:hub:stars'), { v: 1, s: {} });
    if (!ledger || typeof ledger !== 'object') ledger = { v: 1, s: {} };
    if (!ledger.s || typeof ledger.s !== 'object') ledger.s = {};

    var prevTotal = sumLedger(ledger).total;
    var subjects = discoverSubjects();
    var changed = false;

    subjects.forEach(function (info) {
      var subj = info.slug;
      var st = ledger.s[subj] || { learn: {}, notes: {}, cards10: {}, quiz: {}, exam: {}, mistakesCleared: 0 };
      ['learn', 'notes', 'cards10', 'quiz', 'exam'].forEach(function (f) { if (!st[f] || typeof st[f] !== 'object') st[f] = {}; });
      st.mistakesCleared = +st.mistakesCleared || 0;

      // Scan all ks:<subj>:* keys dynamically so unknown units/exams are always counted
      var pfx = 'ks:' + subj + ':';
      var units = getUnitsForSubject(subj);
      var unitMap = {};
      units.forEach(function (u) { unitMap[u.id] = u; });

      for (var i = 0; i < LS.length; i++) {
        var k = LS.key(i);
        if (!k || k.indexOf(pfx) !== 0) continue;
        var sub = k.slice(pfx.length), m;

        if ((m = sub.match(/^unit-([^-]+)-learn$/))) {
          var uid = m[1], obj = J(LS.getItem(k), {});
          var cnt = Object.keys(obj).filter(function (x) { return !!obj[x]; }).length;
          if (cnt > (+st.learn[uid] || 0)) { st.learn[uid] = cnt; changed = true; }
        } else if ((m = sub.match(/^unit-([^-]+)-read$/))) {
          var uidR = m[1], objR = J(LS.getItem(k), {});
          var rcnt = Object.keys(objR).filter(function (x) { return !!objR[x]; }).length;
          var tot = J(LS.getItem(pfx + 'tot-' + uidR), null);
          var rn = (tot && tot.rn) || (unitMap[uidR] && unitMap[uidR].rn) || 0;
          if (rn > 0 && rcnt >= rn && (+st.notes[uidR] || 0) < 1) { st.notes[uidR] = 1; changed = true; }
        } else if ((m = sub.match(/^unit-([^-]+)-cards$/))) {
          var uidC = m[1], objC = J(LS.getItem(k), {});
          var known = Object.keys(objC).filter(function (x) { return objC[x] === 1; }).length;
          var batches = Math.floor(known / 10);
          if (batches > (+st.cards10[uidC] || 0)) { st.cards10[uidC] = batches; changed = true; }
        } else if ((m = sub.match(/^unit-([^-]+)-quiz$/))) {
          var uidQ = m[1], arrQ = J(LS.getItem(k), []);
          if (Array.isArray(arrQ)) {
            arrQ.forEach(function (a) {
              if (!a || !a.n) return;
              var pct = Math.round(100 * (+a.s || 0) / (+a.n || 1));
              var earned = pct >= 80 ? 2 : 1;
              var sid = uidQ + ':' + attemptSig(a);
              if (earned > (+st.quiz[sid] || 0)) { st.quiz[sid] = earned; changed = true; }
            });
          }
        } else if ((m = sub.match(/^exam-(.+)$/))) {
          var pid = m[1], arrE = J(LS.getItem(k), []);
          if (Array.isArray(arrE)) {
            arrE.forEach(function (a) {
              if (!a || !a.n) return;
              var pctE = a.p != null ? +a.p : Math.round(100 * (+a.t || 0) / (+a.n || 1));
              var earnedE = pctE >= 80 ? 4 : 2;
              var sidE = pid + ':' + attemptSig(a);
              if (earnedE > (+st.exam[sidE] || 0)) { st.exam[sidE] = earnedE; changed = true; }
            });
          }
        } else if (sub === 'mistakes') {
          var mObj = J(LS.getItem(k), {});
          var cleared = Object.keys(mObj).filter(function (id) { return mObj[id] && mObj[id].d; }).length;
          if (cleared > st.mistakesCleared) { st.mistakesCleared = cleared; changed = true; }
        }
      }
      if (subj === 'math') {  // +1 per finished 10-question typed-practice set; keep the highest count per unit
        try {
          var ty = JSON.parse(LS.getItem('ks:math:typed-stats'));
          if (ty && ty.v === 1 && ty.u && typeof ty.u === 'object' && !Array.isArray(ty.u)) {
            ['1', '2', '3', '4', '5', '6', '7', '8'].forEach(function (tu) {
              var te = ty.u[tu], tn = te && te.sets;
              if (typeof tn !== 'number' || !isFinite(tn)) return;
              tn = Math.max(0, Math.trunc(tn));
              var tp = st.typed && typeof st.typed === 'object' ? st.typed : {};
              if (tn > (typeof tp[tu] === 'number' && isFinite(tp[tu]) ? tp[tu] : 0)) { tp[tu] = tn; st.typed = tp; changed = true; }
            });
          }
        } catch (e) {}
      }
      ledger.s[subj] = st;
    });

    var summary = sumLedger(ledger);
    if (changed || !LS.getItem('ks:hub:stars')) {
      try { LS.setItem('ks:hub:stars', JSON.stringify(ledger)); } catch (e) {}
    }
    var delta = summary.total - prevTotal;
    if (delta > 0 && prevTotal > 0 && KS.addDailyStars) {
      KS.addDailyStars(delta);
    } else if (delta > 0 && prevTotal === 0 && LS.getItem('ks:_stars_init') === '1' && KS.addDailyStars) {
      KS.addDailyStars(delta);
    }
    try { LS.setItem('ks:_stars_init', '1'); } catch (e) {}
    return summary;
  }

  function sumLedger(ledger) {
    var bySubj = {}, total = 0;
    var sMap = (ledger && ledger.s) || {};
    Object.keys(sMap).forEach(function (subj) {
      var st = sMap[subj] || {};
      var sumObj = function (o) { var t = 0; Object.keys(o || {}).forEach(function (k) { t += (+o[k] || 0); }); return t; };
      var learn = sumObj(st.learn);
      var notes = sumObj(st.notes);
      var cards = sumObj(st.cards10);
      var quiz  = sumObj(st.quiz);
      var exam  = sumObj(st.exam);
      var mist  = Math.floor((+st.mistakesCleared || 0) / 3) * 2;
      var subTot = learn + notes + cards + quiz + exam + mist;
      if (subj === 'math' && st.typed && typeof st.typed === 'object') Object.keys(st.typed).forEach(function (tu) { var tn = st.typed[tu]; if (typeof tn === 'number' && isFinite(tn)) subTot += Math.max(0, Math.trunc(tn)); });
      bySubj[subj] = { total: subTot, learn: learn, notes: notes, cards: cards, quiz: quiz, exam: exam, mistakes: mist, mistakesCleared: +st.mistakesCleared || 0 };
      total += subTot;
    });
    return { total: total, bySubj: bySubj };
  }
  KS.computeStars = computeAndPersistStars;

  // ---- Unit step state + Next-up finder ----
  function getUnitProgress(subj, u) {
    var pfx = 'ks:' + subj + ':unit-' + u.id;
    var tot = J(LS.getItem('ks:' + subj + ':tot-' + u.id), null);
    var ln = (tot && tot.ln) || u.ln || 0;
    var rn = (tot && tot.rn) || u.rn || 0;
    var kn = (tot && tot.kn) || u.kn || 0;
    var learnObj = J(LS.getItem(pfx + '-learn'), {});
    var readObj  = J(LS.getItem(pfx + '-read'), {});
    var cardObj  = J(LS.getItem(pfx + '-cards'), {});
    var quizArr  = J(LS.getItem(pfx + '-quiz'), []);
    var drillsObj = J(LS.getItem('ks:' + subj + ':drills'), {});
    var lDone = Object.keys(learnObj).filter(function (k) { return !!learnObj[k]; }).length;
    var rDone = Object.keys(readObj).filter(function (k) { return !!readObj[k]; }).length;
    var cDone = Object.keys(cardObj).filter(function (k) { return cardObj[k] === 1; }).length;
    var qDone = Array.isArray(quizArr) ? quizArr.length : 0;
    var numM = (u.id || '').match(/(\d+)/);
    var uNum = numM ? parseInt(numM[1], 10) : 0;
    var examArr = uNum ? J(LS.getItem('ks:' + subj + ':exam-u' + uNum), []) : [];
    var scoreDone = (Array.isArray(examArr) && examArr.length > 0) || Object.keys(drillsObj).length > 0;

    var steps = {
      learn: ln > 0 ? lDone >= ln : lDone > 0,
      notes: rn > 0 ? rDone >= rn : rDone > 0,
      cards: cDone >= Math.min(10, kn || 10),
      quiz:  qDone > 0,
      score: scoreDone
    };
    var started = lDone > 0 || rDone > 0 || cDone > 0 || qDone > 0;
    var allDone = steps.learn && steps.notes && steps.cards && steps.quiz && steps.score;
    return { lDone: lDone, ln: ln, rDone: rDone, rn: rn, cDone: cDone, kn: kn, qDone: qDone, steps: steps, started: started, allDone: allDone };
  }

  var STEP_META = [
    { id: 'learn', zh: '学习', en: 'Learn', ic: '🎓' },
    { id: 'notes', zh: '笔记', en: 'Notes', ic: '📖' },
    { id: 'cards', zh: '闪卡', en: 'Flashcards', ic: '🃏' },
    { id: 'quiz',  zh: '测验', en: 'Quiz', ic: '✅' },
    { id: 'score', zh: '拿分', en: 'Score', ic: '🎯' }
  ];

  function findNextForSubject(subj, prefixHref) {
    var units = getUnitsForSubject(subj);
    var pfx = prefixHref || '';
    if (!units.length) {
      return { href: pfx + 'index.html', zh: '开始学习', en: 'Start learning', step: 'learn' };
    }
    // Prefer an in-progress unit first, else first unstarted unit
    var candidate = null;
    for (var i = 0; i < units.length; i++) {
      var up = getUnitProgress(subj, units[i]);
      if (up.started && !up.allDone) { candidate = { u: units[i], up: up }; break; }
    }
    if (!candidate) {
      for (var j = 0; j < units.length; j++) {
        var up2 = getUnitProgress(subj, units[j]);
        if (!up2.allDone) { candidate = { u: units[j], up: up2 }; break; }
      }
    }
    if (!candidate) {
      return { href: pfx + 'exam.html', zh: '所有单元已完成！来做模拟试卷', en: 'All units done! Try a Mock Exam', step: 'exam' };
    }
    var step = STEP_META[0];
    for (var k = 0; k < STEP_META.length; k++) {
      if (!candidate.up.steps[STEP_META[k].id]) { step = STEP_META[k]; break; }
    }
    var href = candidate.u.file ? (pfx + candidate.u.file + '#' + step.id) : (pfx + 'index.html');
    return {
      href: href,
      zh: candidate.u.zh + ' · ' + step.ic + ' ' + step.zh,
      en: candidate.u.en + ' · ' + step.en,
      step: step.id,
      unit: candidate.u
    };
  }

  function findMistakesNudge(subjFilter) {
    var subjects = subjFilter ? [{ slug: subjFilter }] : discoverSubjects();
    var best = null;
    subjects.forEach(function (info) {
      var m = J(LS.getItem('ks:' + info.slug + ':mistakes'), {});
      var open = 0, repeat = 0;
      Object.keys(m).forEach(function (id) {
        var x = m[id];
        if (x && !x.d) { open++; if ((+x.w || 0) >= 2) repeat++; }
      });
      if (open > 0 && (!best || repeat > best.repeat || (repeat === best.repeat && open > best.open))) {
        best = { subj: info.slug, open: open, repeat: repeat };
      }
    });
    return best;
  }

  // ---- CSS ----
  var UX_CSS = [
    '.ks-starbar{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;background:linear-gradient(135deg,#fff8dc,#ffefc2);border:2px solid #f2c94c;border-radius:16px;padding:10px 14px;margin:0 0 14px;box-shadow:0 2px 8px rgba(212,160,23,.14);color:#3a2b00;max-width:100%;box-sizing:border-box}',
    '.ks-star-main{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-weight:700;font-size:17px}',
    '.ks-star-count{font-size:22px;color:var(--color-star,#8a5300)}',
    '.ks-star-sub{font-size:13.5px;font-weight:600;background:rgba(255,255,255,.78);padding:4px 10px;border-radius:999px;color:#5c4300}',
    '.ks-star-help{min-height:44px;min-width:44px;padding:6px 12px;border-radius:12px;border:1.5px solid #e0b43c;background:#fff;color:#5c4300;font:inherit;font-size:13px;font-weight:600;cursor:pointer}',
    '.ks-star-rules{width:100%;font-size:13px;line-height:1.55;background:rgba(255,255,255,.86);border-radius:12px;padding:10px 12px;color:#4a3b10;margin-top:4px}',
    '.ks-nextup{display:flex;align-items:center;justify-content:space-between;gap:12px;background:var(--color-next,#1b7a4e);color:#fff;text-decoration:none;border-radius:16px;padding:14px 16px;margin:0 0 14px;box-shadow:0 4px 12px rgba(31,138,91,.22);min-height:56px;max-width:100%;box-sizing:border-box}',
    '.ks-nextup:hover{background:var(--color-next-hover,#15613e)}',
    '.ks-nextup:focus-visible,.ks-nexttab:focus-visible,.ks-step:focus-visible,.ks-star-help:focus-visible,.ks-nudge:focus-visible{outline:3px solid var(--color-focus,#1f5fa8);outline-offset:3px}',
    '.ks-nextup-l{display:flex;align-items:center;gap:12px;min-width:0}',
    '.ks-nextup-ic{font-size:26px;flex:0 0 auto}',
    '.ks-nextup-txt{min-width:0}',
    '.ks-nextup-tag{font-size:14px;font-weight:700;letter-spacing:.03em;opacity:.92;text-transform:uppercase}',
    '.ks-nextup-zh{font-size:17px;font-weight:700;word-break:break-word}',
    '.ks-nextup-en{font-size:13.5px;opacity:.94;word-break:break-word}',
    '.ks-nextup-go{flex:0 0 auto;background:rgba(255,255,255,.22);padding:8px 14px;border-radius:999px;font-weight:700;font-size:14px;min-height:44px;display:inline-flex;align-items:center}',
    '.ks-nudge{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;background:linear-gradient(135deg,#f3f0ff,#e8f6f3);border:1.5px solid #b8c9e8;border-radius:14px;padding:10px 14px;margin:0 0 14px;color:#283c54;text-decoration:none;min-height:48px;max-width:100%;box-sizing:border-box}',
    '.ks-nudge:hover{filter:brightness(.98)}',
    '.ks-nudge-txt{font-size:14px;line-height:1.45}.ks-nudge-txt b{color:#2f5ea8}',
    '.ks-nudge-pill{background:#fff;border:1.5px solid #8fb2e6;color:#275399;font-weight:700;font-size:13px;padding:6px 12px;border-radius:999px;min-height:44px;display:inline-flex;align-items:center}',
    '.ks-stepstrip{display:flex;align-items:stretch;gap:6px;flex-wrap:wrap;background:#fff;border:1.5px solid #dde6f0;border-radius:14px;padding:8px;margin:0 0 14px;box-shadow:0 2px 6px rgba(0,0,0,.04);max-width:100%;box-sizing:border-box}',
    '.ks-step{flex:1 1 88px;min-height:44px;padding:6px 8px;border-radius:10px;border:1.5px solid #d7e2ee;background:#f7fafd;color:#334;font:inherit;font-size:13px;font-weight:600;cursor:pointer;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;line-height:1.25;box-sizing:border-box}',
    '.ks-step .ks-st-en{font-size:13px;font-weight:400;opacity:.82}',
    '.ks-step.done{background:#e7f7ee;border-color:#5bb884;color:#17633a}',
    '.ks-step.cur{border-color:#2f7fd1;box-shadow:0 0 0 2px rgba(47,127,209,.22);background:#edf5ff;color:#184f8f}',
    '.ks-nexttab-wrap{margin:20px 0 6px;display:flex;justify-content:flex-end}',
    '.ks-nexttab{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:48px;padding:10px 18px;border-radius:14px;border:0;background:linear-gradient(135deg,#2f7fd1,#1f8a5b);color:#fff;font:inherit;font-size:15.5px;font-weight:700;cursor:pointer;text-decoration:none;box-shadow:0 3px 10px rgba(47,127,209,.22);max-width:100%;box-sizing:border-box}',
    '@media(max-width:500px){.ks-nextup{flex-direction:column;align-items:stretch}.ks-nextup-go{justify-content:center}.ks-nexttab-wrap{justify-content:stretch}.ks-nexttab{width:100%}}',
    '.ks-nextup-left,.ks-steps-left{font-size:14px;font-weight:600}',
    '.ks-nextup-left{opacity:.95;margin-top:2px}',
    '.ks-steps-left{flex:1 1 100%;color:var(--color-ink-2,#4a5563);padding:0 4px}',
    '@media print{.ks-starbar,.ks-nextup,.ks-nudge,.ks-stepstrip,.ks-nexttab-wrap{display:none}}'
  ].join('');

  function el(tag, attrs, html) {
    var e = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) { e.setAttribute(k, attrs[k]); });
    if (html != null) e.innerHTML = html;
    return e;
  }

  function injectCss() {
    if (document.getElementById('ks-ux-css')) return;
    var s = el('style', { id: 'ks-ux-css' });
    s.textContent = UX_CSS;
    document.head.appendChild(s);
  }

  // ---- Render Star Bar ----
  function renderStarBar(page) {
    var main = document.querySelector('main');
    if (!main) return;
    var summary = computeAndPersistStars();
    var bar = document.getElementById('ks-starbar');
    if (!bar) {
      bar = el('div', { id: 'ks-starbar', 'class': 'ks-starbar', 'data-novoice': '1' });
      main.insertBefore(bar, main.firstChild);
    }
    var subInfo = null;
    if (page.subj) {
      var list = discoverSubjects();
      for (var i = 0; i < list.length; i++) if (list[i].slug === page.subj) subInfo = list[i];
    }
    var subStars = page.subj && summary.bySubj[page.subj] ? summary.bySubj[page.subj].total : 0;
    var rulesOpen = bar.dataset.open === '1';
    bar.innerHTML =
      '<div class="ks-star-main">' +
        '<span>⭐ <span class="ks-star-count">' + summary.total + '</span> 颗星 Stars</span>' +
        (subInfo ? '<span class="ks-star-sub">' + subInfo.ic + ' ' + subInfo.zh + ' ' + subInfo.en + ': ⭐ ' + subStars + '</span>' : '') +
      '</div>' +
      '<button type="button" class="ks-star-help" aria-expanded="' + (rulesOpen ? 'true' : 'false') + '">✨ 怎么赚星 How to earn</button>' +
      '<div class="ks-star-rules"' + (rulesOpen ? '' : ' hidden') + '>' +
        '<b>星星只加不减！Stars only go up — wrong answers never lose stars:</b><br>' +
        '• 🎓 每学完 1 课 Learn lesson: <b>+1 ⭐</b> · 📖 每读完 1 单元笔记 Unit Notes: <b>+1 ⭐</b> · 🃏 每记住 10 张闪卡 10 flashcards: <b>+1 ⭐</b><br>' +
        '• ✅ 每完成 1 次测验 Quiz: <b>+1 ⭐</b>（80%+ 再加 <b>+1 ⭐</b>） · 🌟 每清除 3 道错题 3 mistakes cleared: <b>+2 ⭐</b> · 📝 每完成 1 份试卷 Exam paper: <b>+2 ⭐</b>（80%+ 再加 <b>+2 ⭐</b>）' +
      '</div>';
    bar.querySelector('.ks-star-help').onclick = function () {
      bar.dataset.open = bar.dataset.open === '1' ? '0' : '1';
      renderStarBar(page);
    };
  }

  // ---- Remaining steps (read-only, computed from progress already read; no storage writes) ----
  function stepsLeftInUnit(up) { var n = 0; STEP_META.forEach(function (st) { if (!up.steps[st.id]) n++; }); return n; }
  function unitsLeftInSubject(subj) {
    var left = 0, steps = 0;
    getUnitsForSubject(subj).forEach(function (u) { var up = getUnitProgress(subj, u); if (!up.allDone) { left++; steps += stepsLeftInUnit(up); } });
    return { units: left, steps: steps };
  }
  function leftLine(zh, en) { return '<div class="ks-nextup-left">' + zh + ' · ' + en + '</div>'; }

  // ---- Render Next-Up Card & Gentle 3-Mistake Nudge (Hub & Subject Home) ----
  function renderHomeCues(page) {
    var main = document.querySelector('main');
    if (!main) return;
    var anchor = document.getElementById('ks-starbar');

    // Choose next step
    var next = null;
    if (page.kind === 'subject-home' && page.subj) {
      next = findNextForSubject(page.subj, '');
      var ul = unitsLeftInSubject(page.subj);
      if (ul.units > 0) next.left = leftLine('还剩 ' + ul.units + ' 个单元', ul.units + (ul.units === 1 ? ' unit left' : ' units left'));
      // Hide legacy Sejarah #next so there is strictly ONE obvious Next-up button
      var oldNext = document.getElementById('next');
      if (oldNext && oldNext.tagName === 'A' && oldNext.id !== 'ks-nextup') oldNext.style.display = 'none';
    } else if (page.kind === 'hub') {
      var subjects = discoverSubjects();
      // Prefer a subject with an in-progress unit, else first subject
      var picked = subjects[0];
      for (var i = 0; i < subjects.length; i++) {
        var uList = getUnitsForSubject(subjects[i].slug);
        var hasInProg = uList.some(function (u) { var up = getUnitProgress(subjects[i].slug, u); return up.started && !up.allDone; });
        if (hasInProg) { picked = subjects[i]; break; }
      }
      if (picked) {
        var nxt = findNextForSubject(picked.slug, picked.slug + '/');
        var hl = 0;
        subjects.forEach(function (si) { hl += unitsLeftInSubject(si.slug).units; });
        next = {
          left: hl > 0 ? leftLine('还剩 ' + hl + ' 个单元', hl + (hl === 1 ? ' unit left' : ' units left')) : '',
          href: nxt.href,
          zh: picked.ic + ' ' + picked.zh + ' · ' + nxt.zh,
          en: picked.en + ' · ' + nxt.en
        };
      }
    }

    if (next) {
      var card = document.getElementById('ks-nextup');
      if (!card) {
        card = el('a', { id: 'ks-nextup', 'class': 'ks-nextup', 'data-novoice': '1' });
        if (anchor && anchor.nextSibling) main.insertBefore(card, anchor.nextSibling);
        else main.insertBefore(card, main.firstChild);
      }
      card.setAttribute('href', next.href);
      card.innerHTML =
        '<div class="ks-nextup-l"><span class="ks-nextup-ic">▶️</span>' +
        '<div class="ks-nextup-txt"><div class="ks-nextup-tag">下一步 · Next up</div>' +
        '<div class="ks-nextup-zh">' + next.zh + '</div>' +
        '<div class="ks-nextup-en">' + next.en + '</div>' + (next.left || '') + '</div></div>' +
        '<span class="ks-nextup-go">继续 Go ➜</span>';
    }

    // Gentle 3-mistake nudge (warm, zero red warning badges!)
    var nudgeInfo = findMistakesNudge(page.kind === 'subject-home' ? page.subj : null);
    var nudgeEl = document.getElementById('ks-nudge');
    if (nudgeInfo && (nudgeInfo.repeat >= 1 || nudgeInfo.open >= 3)) {
      if (!nudgeEl) {
        nudgeEl = el('a', { id: 'ks-nudge', 'class': 'ks-nudge', 'data-novoice': '1' });
        var after = document.getElementById('ks-nextup') || anchor;
        if (after && after.nextSibling) main.insertBefore(nudgeEl, after.nextSibling);
        else main.insertBefore(nudgeEl, main.firstChild);
      }
      var href = page.kind === 'hub' ? (nudgeInfo.subj + '/mistakes.html') : 'mistakes.html';
      var cntText = nudgeInfo.repeat >= 1
        ? ('有 ' + nudgeInfo.repeat + ' 道常错题等你拿下')
        : ('错题本有 ' + nudgeInfo.open + ' 道题');
      nudgeEl.setAttribute('href', href);
      nudgeEl.innerHTML =
        '<div class="ks-nudge-txt">🌟 <b>赚额外星星 Bonus stars!</b> ' + cntText + ' — 复习清除 3 道错题就能赚 <b>+2 ⭐</b>！<br>' +
        '<span style="font-size:12.5px;opacity:.88">Clear 3 mistakes in My Mistakes to earn +2 bonus stars. No pressure, take your time!</span></div>' +
        '<span class="ks-nudge-pill">去赚 +2 ⭐ Practise ➜</span>';
    } else if (nudgeEl) {
      nudgeEl.remove();
    }
  }

  // ---- Per-Unit Step Strip & End-of-Tab "Next step ->" Buttons ----
  function currentUnitMeta(subj) {
    var dEl = document.getElementById('data');
    var uid = null, kn = 0;
    if (dEl) {
      var d = J(dEl.textContent, null);
      if (d) { uid = d.id; kn = Array.isArray(d.cards) ? d.cards.length : 0; }
    }
    var ln = document.querySelectorAll('.ld').length;
    var rn = document.querySelectorAll('.rd').length;
    var units = getUnitsForSubject(subj);
    for (var i = 0; i < units.length; i++) {
      if (uid && units[i].id === uid) return { id: uid, file: units[i].file, exam: units[i].exam, zh: units[i].zh, en: units[i].en, ln: ln || units[i].ln, rn: rn || units[i].rn, kn: kn || units[i].kn };
    }
    var numM = (uid || location.pathname).match(/(\d+)/);
    var num = numM ? parseInt(numM[1], 10) : 0;
    return { id: uid || ('U' + num), file: '', exam: num ? ('exam-unit' + ('0' + num).slice(-2) + '.html') : 'exam.html', zh: '', en: '', ln: ln, rn: rn, kn: kn };
  }

  function activeTabId() {
    var on = document.querySelector('nav button.on[data-p]');
    return on ? on.dataset.p : 'learn';
  }

  function goTab(id) {
    var btn = document.querySelector('nav button[data-p="' + id + '"]');
    if (btn) { btn.click(); window.scrollTo({ top: 0, behavior: 'smooth' }); }
  }

  function renderUnitCues(page) {
    var main = document.querySelector('main');
    if (!main) return;
    var u = currentUnitMeta(page.subj);
    var up = getUnitProgress(page.subj, u);
    var cur = activeTabId();

    var strip = document.getElementById('ks-stepstrip');
    if (!strip) {
      strip = el('div', { id: 'ks-stepstrip', 'class': 'ks-stepstrip', 'data-novoice': '1', role: 'navigation', 'aria-label': 'Unit steps' });
      var prog = main.querySelector('.prog');
      if (prog && prog.nextSibling) main.insertBefore(strip, prog.nextSibling);
      else {
        var star = document.getElementById('ks-starbar');
        if (star && star.nextSibling) main.insertBefore(strip, star.nextSibling);
        else main.insertBefore(strip, main.firstChild);
      }
    }

    strip.innerHTML = '';
    var leftN = stepsLeftInUnit(up);
    var leftEl = document.createElement('div');
    leftEl.className = 'ks-steps-left';
    leftEl.textContent = leftN > 0 ? ('还剩 ' + leftN + ' 步 · ' + leftN + (leftN === 1 ? ' step left' : ' steps left')) : '全部完成！ All steps done! ⭐';
    strip.appendChild(leftEl);
    STEP_META.forEach(function (st, idx) {
      var done = !!up.steps[st.id];
      var cls = 'ks-step' + (done ? ' done' : '') + (cur === st.id ? ' cur' : '');
      var b = el('button', { type: 'button', 'class': cls, 'data-step': st.id },
        '<span>' + (done ? '✅ ' : (idx + 1) + '. ') + st.ic + ' ' + st.zh + '</span>' +
        '<span class="ks-st-en">' + st.en + '</span>'
      );
      if (cur === st.id) b.setAttribute('aria-current', 'step');
      b.onclick = function () { goTab(st.id); renderUnitCues(page); };
      strip.appendChild(b);
    });

    // End-of-tab "Next step ->" buttons
    var nextFlow = [
      { pane: 'learn', target: 'notes', zh: '下一步：📖 笔记', en: 'Next step: Notes' },
      { pane: 'notes', target: 'cards', zh: '下一步：🃏 闪卡', en: 'Next step: Flashcards' },
      { pane: 'cards', target: 'quiz',  zh: '下一步：✅ 测验', en: 'Next step: Quiz' },
      { pane: 'quiz',  target: 'score', zh: '下一步：🎯 拿分', en: 'Next step: Score' },
      { pane: 'score', href: u.exam || 'exam.html', zh: '下一步：📝 单元试卷', en: 'Next step: Unit Exam' }
    ];
    // Hide legacy #go-notes to avoid duplicate button at bottom of Learn
    var legacyGo = document.getElementById('go-notes');
    if (legacyGo) legacyGo.style.display = 'none';

    nextFlow.forEach(function (nf) {
      var pane = document.getElementById(nf.pane);
      if (!pane || pane.querySelector('.ks-nexttab-wrap')) return;
      var wrap = el('div', { 'class': 'ks-nexttab-wrap', 'data-novoice': '1' });
      if (nf.href) {
        var a = el('a', { 'class': 'ks-nexttab', href: nf.href }, nf.zh + ' · ' + nf.en + ' ➜');
        wrap.appendChild(a);
      } else {
        var btn = el('button', { type: 'button', 'class': 'ks-nexttab' }, nf.zh + ' · ' + nf.en + ' ➜');
        btn.onclick = function () { goTab(nf.target); renderUnitCues(page); };
        wrap.appendChild(btn);
      }
      pane.appendChild(wrap);
    });
  }

  // ---- Lightweight Radar Capture (MCQ/True-False vs Structured/Keyword) ----
  function wireRadarHooks(page) {
    if (!page.subj || !KS.logRadarHit) return;
    if (page.kind === 'unit') {
      var u = currentUnitMeta(page.subj);
      // Observe quiz answers in #qarea
      var qarea = document.getElementById('qarea');
      if (qarea && !qarea.dataset.ksRadar) {
        qarea.dataset.ksRadar = '1';
        qarea.addEventListener('click', function (ev) {
          var t = ev.target && ev.target.closest ? ev.target.closest('.opt, #chk') : null;
          if (!t) return;
          setTimeout(function () {
            var fb = document.getElementById('fb');
            if (!fb || !fb.classList.contains('show')) return;
            var ok = fb.classList.contains('ok');
            var qnum = qarea.querySelector('.qnum');
            var txt = qnum ? qnum.textContent : '';
            var qt = /(Multiple choice|True \/ False|选择题|对错题)/i.test(txt) ? 'obj' : 'struct';
            KS.logRadarHit(page.subj, u.id, qt, ok);
          }, 0);
        });
      }
      // Observe score-tab data questions (.dq .dop -> obj) and drills (.drill .dbtn -> struct)
      var scorePane = document.getElementById('score');
      if (scorePane && !scorePane.dataset.ksRadar) {
        scorePane.dataset.ksRadar = '1';
        scorePane.addEventListener('click', function (ev) {
          var dop = ev.target && ev.target.closest ? ev.target.closest('.dq .dop') : null;
          if (dop) {
            var dq = dop.closest('.dq');
            var ok = dq && (+dop.dataset.k === +dq.dataset.a);
            KS.logRadarHit(page.subj, u.id, 'obj', !!ok);
          }
        });
      }
    } else if (page.kind === 'exam') {
      var submitBtn = document.getElementById('submit');
      if (submitBtn && !submitBtn.dataset.ksRadar) {
        submitBtn.dataset.ksRadar = '1';
        submitBtn.addEventListener('click', function () {
          setTimeout(function () {
            if (!document.body.classList.contains('done')) return;
            var pEl = document.getElementById('pdata');
            var P = pEl ? J(pEl.textContent, null) : null;
            if (!P) return;
            var uid = P.id || '';
            // Section A (MCQ) -> obj
            document.querySelectorAll('.qa .op.sel').forEach(function (op) {
              KS.logRadarHit(page.subj, uid, 'obj', op.classList.contains('right'));
            });
            // Section B -> tick/true-false = obj, dropdown/matching = struct
            document.querySelectorAll('.tkrow .tb.sel').forEach(function (tb) {
              KS.logRadarHit(page.subj, uid, 'obj', tb.classList.contains('right'));
            });
            document.querySelectorAll('select.bm').forEach(function (sel) {
              if (sel.value !== '') KS.logRadarHit(page.subj, uid, 'struct', sel.classList.contains('right'));
            });
          }, 50);
        });
      }
    }
  }

  // ---- Boot & live refresh ----
  function refresh() {
    var page = detectPage();
    if (page.kind === 'hub') scanHubDomIntoCatalog();
    if (page.kind === 'subject-home' && page.subj) scanSubjectHomeUnits(page.subj);
    if (page.kind === 'hub' || page.subj) {
      injectCss();
      renderStarBar(page);
      if (page.kind === 'hub' || page.kind === 'subject-home') renderHomeCues(page);
      if (page.kind === 'unit') {
        renderUnitCues(page);
        document.querySelectorAll('nav button[data-p]').forEach(function (b) {
          if (!b.dataset.ksStepBound) {
            b.dataset.ksStepBound = '1';
            b.addEventListener('click', function () { setTimeout(function () { renderUnitCues(page); }, 0); });
          }
        });
      }
      wireRadarHooks(page);
    }
  }

  function boot() {
    refresh();
    window.addEventListener('ks-local-change', refresh);
    window.addEventListener('ks-synced', refresh);
    window.addEventListener('storage', refresh);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  // ---- 中文考试模式 Chinese-only exam mode (shared; a page opts in with <html ... data-exam-zh>) ----
  // Setting: device-only key ks:_exam-zh ('1' = on). Reveal log: device-only key ks:_exam-zh-reveals (additive daily counts).
  // Both start with ks:_ so sync.js isData() never uploads them. No Math.random here (keeps page shuffles unchanged).
  // Optional scope: data-exam-zh-scope on one or more containers limits the mode to those containers. None = whole page.
  // data-ez-skip exempts that element and its whole subtree.
  (function () {
    var root = document.documentElement;
    if (!root || !root.hasAttribute('data-exam-zh')) return;   // not opted in: do nothing at all
    var KEY = 'ks:_exam-zh', RKEY = 'ks:_exam-zh-reveals';
    var on = false;
    function get(k) { try { return LS.getItem(k); } catch (e) { return null; } }
    function put(k, v) { try { LS.setItem(k, v); } catch (e) {} }
    on = get(KEY) !== '0';   // default ON: only an explicit '0' from the toggle turns it off

    var CSS = [
      'html.ks-ez-on .en,html.ks-ez-on .ks-ez-g{filter:blur(5px);cursor:pointer;-webkit-user-select:none;user-select:none}',
      'html.ks-ez-on .en.ks-ez-show,html.ks-ez-on .ks-ez-g.ks-ez-show{filter:none;cursor:auto;-webkit-user-select:auto;user-select:auto}',
      'html.ks-ez-on .en:focus-visible,html.ks-ez-on .ks-ez-g:focus-visible{outline:3px solid var(--color-focus,#1f5fa8);outline-offset:2px}',
      'html.ks-ez-on.ks-ez-scoped .en,html.ks-ez-on.ks-ez-scoped .ks-ez-g{filter:none;cursor:auto;-webkit-user-select:auto;user-select:auto}',
      'html.ks-ez-on.ks-ez-scoped [data-exam-zh-scope].en,html.ks-ez-on.ks-ez-scoped [data-exam-zh-scope] .en,html.ks-ez-on.ks-ez-scoped [data-exam-zh-scope].ks-ez-g,html.ks-ez-on.ks-ez-scoped [data-exam-zh-scope] .ks-ez-g{filter:blur(5px);cursor:pointer;-webkit-user-select:none;user-select:none}',
      'html.ks-ez-on.ks-ez-scoped [data-exam-zh-scope].ks-ez-show,html.ks-ez-on.ks-ez-scoped [data-exam-zh-scope] .ks-ez-show{filter:none;cursor:auto;-webkit-user-select:auto;user-select:auto}',
      'html.ks-ez-on [data-ez-skip].en,html.ks-ez-on [data-ez-skip] .en,html.ks-ez-on [data-ez-skip].ks-ez-g,html.ks-ez-on [data-ez-skip] .ks-ez-g,html.ks-ez-on.ks-ez-scoped [data-exam-zh-scope] [data-ez-skip].en,html.ks-ez-on.ks-ez-scoped [data-exam-zh-scope] [data-ez-skip] .en,html.ks-ez-on.ks-ez-scoped [data-exam-zh-scope] [data-ez-skip].ks-ez-g,html.ks-ez-on.ks-ez-scoped [data-exam-zh-scope] [data-ez-skip] .ks-ez-g,html.ks-ez-on.ks-ez-scoped [data-exam-zh-scope][data-ez-skip]{filter:none;cursor:auto;-webkit-user-select:auto;user-select:auto;outline:none}',
      'html.ks-ez-on.ks-ez-scoped .en:focus-visible,html.ks-ez-on.ks-ez-scoped .ks-ez-g:focus-visible{outline:none}',
      'html.ks-ez-on.ks-ez-scoped [data-exam-zh-scope] .en:focus-visible,html.ks-ez-on.ks-ez-scoped [data-exam-zh-scope] .ks-ez-g:focus-visible{outline:3px solid var(--color-focus,#1f5fa8);outline-offset:2px}',
      'html.ks-ez-on [data-ez-skip] .en:focus-visible,html.ks-ez-on [data-ez-skip] .ks-ez-g:focus-visible,html.ks-ez-on [data-ez-skip].en:focus-visible,html.ks-ez-on.ks-ez-scoped [data-exam-zh-scope] [data-ez-skip] .en:focus-visible,html.ks-ez-on.ks-ez-scoped [data-exam-zh-scope] [data-ez-skip] .ks-ez-g:focus-visible{outline:none}',
      '#ks-ez{display:flex;flex-direction:column;align-items:flex-start;gap:6px;margin:8px 12px;max-width:calc(100vw - 24px);font:14px/1.25 "Noto Sans CJK SC","PingFang SC","Microsoft YaHei",Arial,sans-serif}',
      '#ks-ez .ks-ez-t{display:grid;grid-template-columns:auto auto;align-items:center;column-gap:6px;max-width:190px;text-align:left;border:2px solid #8a94a6;border-radius:22px;background:#fff;color:#25303b;padding:6px 12px;font:inherit;font-weight:700;cursor:pointer;box-shadow:0 3px 10px rgba(0,0,0,.18);min-height:44px}',
      '#ks-ez .ks-ez-t[aria-checked="true"]{background:#5b3fa6;border-color:#5b3fa6;color:#fff}',
      '#ks-ez .ks-ez-sw{display:inline-block;min-width:44px;text-align:center;border-radius:12px;padding:2px 6px;background:#e6e9ef;color:#25303b;font-size:13px}',
      '#ks-ez .ks-ez-t[aria-checked="true"] .ks-ez-sw{background:#fff;color:#5b3fa6}',
      '#ks-ez .ks-ez-t:focus-visible{outline:3px solid var(--color-focus,#1f5fa8);outline-offset:2px}',
      
      '#ks-ez .ks-ez-p button{font:inherit;margin:6px 6px 0 0;padding:6px 10px;border-radius:10px;border:1px solid #8a94a6;background:#fff;cursor:pointer;min-height:36px}',
      '#ks-ez .ks-ez-p button.ks-ez-yes{background:#5b3fa6;border-color:#5b3fa6;color:#fff;font-weight:700}',
      '@media(max-width:520px){#ks-ez{font-size:13px}#ks-ez .ks-ez-t{padding:5px 9px}}',
      '@media print{#ks-ez{display:none!important}html.ks-ez-on .en,html.ks-ez-on .ks-ez-g{filter:none!important}}'
    ].join('');

    // ---- English outside .en: wrap Latin runs in <span class="ks-ez-g"> (English glosses, <small> subtitles, mixed labels) ----
    var SKIP_CLOSEST = 'script,style,noscript,textarea,svg,.en,#ks-ez,#kv-bar,.kv-b,.ks-auth,[data-ez-skip]';
    var RUN = /[A-Za-z][A-Za-z'’\-]*(?:(?:[\s\-\/&.,:;'’()]+|\d+)[A-Za-z][A-Za-z'’\-]*)*/g;
    var wrapped = [];   // spans we added, for exact unwrap
    var marked = [];    // elements marked in place
    var busy = false;
    var scoped = false;
    function syncScope() {
      var now = !!document.querySelector('[data-exam-zh-scope]');
      var changed = now !== scoped;
      scoped = now;
      root.classList.toggle('ks-ez-scoped', scoped);
      return changed;
    }
    function applies(e) {
      if (!e || !e.closest) return false;
      if (e.closest('[data-ez-skip]')) return false;
      return !scoped || !!e.closest('[data-exam-zh-scope]');
    }
    function wrapAll() {
      if (syncScope()) unwrapAll();   // scopes were added to or removed from the page: rebuild for the new area
      var w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
      var list = [], n;
      while ((n = w.nextNode())) {
        var t = n.nodeValue;
        if (!/[A-Za-z]{2}/.test(t)) continue;
        var p = n.parentNode;
        if (!p || p.nodeType !== 1 || (p.closest && p.closest(SKIP_CLOSEST))) continue;
        if (scoped && !(p.closest && p.closest('[data-exam-zh-scope]'))) continue;
        if (p.closest && p.closest('.ks-ez-g')) continue;
        // element holding only English text: mark the element itself, so page scripts that rewrite its text keep the blur
        if (p !== document.body && p.children.length === 0 && !/[\u3400-\u9fff]/.test(p.textContent) && !/^(BUTTON|A|LABEL|OPTION|SELECT|SUMMARY)$/.test(p.tagName) && p.childNodes.length === 1) {
          p.classList.add('ks-ez-g'); p.setAttribute('data-ks-ez-self', '1'); marked.push(p); continue;
        }
        list.push(n);
      }
      list.forEach(function (node) {
        var t = node.nodeValue, frag = document.createDocumentFragment(), last = 0, m, any = false;
        RUN.lastIndex = 0;
        while ((m = RUN.exec(t))) {
          if (m[0].replace(/[^A-Za-z]/g, '').length < 2) continue;
          any = true;
          if (m.index > last) frag.appendChild(document.createTextNode(t.slice(last, m.index)));
          var s = document.createElement('span'); s.className = 'ks-ez-g'; s.appendChild(document.createTextNode(m[0]));
          frag.appendChild(s); wrapped.push(s);
          last = m.index + m[0].length;
        }
        if (!any) return;
        if (last < t.length) frag.appendChild(document.createTextNode(t.slice(last)));
        node.parentNode.replaceChild(frag, node);
      });
      markFocusable();
    }
    function unwrapAll() {
      wrapped.forEach(function (s) {
        var p = s.parentNode; if (!p) return;
        while (s.firstChild) p.insertBefore(s.firstChild, s);
        p.removeChild(s); p.normalize();
      });
      wrapped = [];
      document.querySelectorAll('[data-ks-ez-self]').forEach(function (e) { e.classList.remove('ks-ez-g', 'ks-ez-show'); e.removeAttribute('data-ks-ez-self'); });
      marked = [];
      document.querySelectorAll('.ks-ez-g').forEach(function (s) { // spans orphaned by page re-renders keep text only
        var p = s.parentNode; if (!p) return;
        while (s.firstChild) p.insertBefore(s.firstChild, s);
        p.removeChild(s); p.normalize();
      });
      document.querySelectorAll('[data-ks-ez-tab]').forEach(function (e) { e.removeAttribute('tabindex'); e.removeAttribute('data-ks-ez-tab'); e.removeAttribute('aria-label'); });
      document.querySelectorAll('.ks-ez-show').forEach(function (e) { e.classList.remove('ks-ez-show'); });
    }
    function markFocusable() {
      document.querySelectorAll('.en,.ks-ez-g').forEach(function (e) {
        if (e.closest('#ks-ez') || !applies(e)) return;
        if (!e.hasAttribute('tabindex')) { e.setAttribute('tabindex', '0'); e.setAttribute('data-ks-ez-tab', '1'); }
        if (e.hasAttribute('data-ks-ez-tab') && !e.hasAttribute('aria-label')) e.setAttribute('aria-label', e.classList.contains('ks-ez-show') ? '英文 English' : '英文已模糊，按 Enter 显示 Blurred English, press Enter to show');
      });
    }

    // ---- reveal ----
    function logReveal() {
      var o; try { o = JSON.parse(get(RKEY) || '{}'); } catch (e) { o = {}; }
      if (!o || typeof o !== 'object') o = {};
      if (!o.days || typeof o.days !== 'object') o.days = {};
      var d = new Date(), k = d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
      var pg = (location.pathname.split('/').pop() || 'index.html');
      var day = o.days[k]; if (!day || typeof day !== 'object') day = o.days[k] = { n: 0, pages: {} };
      day.n = (day.n || 0) + 1;
      if (!day.pages || typeof day.pages !== 'object') day.pages = {};
      day.pages[pg] = (day.pages[pg] || 0) + 1;
      o.total = (o.total || 0) + 1; o.v = 1;
      put(RKEY, JSON.stringify(o));
    }
    function target(el) {
      if (!el || !el.closest) return null;
      var g = el.closest('.ks-ez-g'); if (g) return g;
      var e = el.closest('.en'); return e;
    }
    function reveal(e) {
      if (!e || !applies(e) || e.classList.contains('ks-ez-show')) return false;
      // reveal this line only: if the tap landed on a gloss inside an .en, reveal the gloss; otherwise the .en line
      e.classList.add('ks-ez-show');
      if (e.hasAttribute('data-ks-ez-tab')) e.setAttribute('aria-label', '英文 English');
      logReveal();
      return true;
    }
    function reblur() {
      document.querySelectorAll('.ks-ez-show').forEach(function (e) {
        if (!applies(e)) return;
        e.classList.remove('ks-ez-show');
        if (e.hasAttribute('data-ks-ez-tab')) e.setAttribute('aria-label', '英文已模糊，按 Enter 显示 Blurred English, press Enter to show');
      });
    }
    document.addEventListener('click', function (ev) {
      if (!on) return;
      var e = target(ev.target);
      if (!e || e.closest('#ks-ez') || !applies(e) || !applies(ev.target)) return;
      if (e.classList.contains('ks-ez-show')) return;   // already shown: normal behaviour
      // answer options / check buttons: first tap only reveals, so English is never picked by accident.
      // tabs, links and navigation buttons still do their normal action on that tap.
      var ctl = e.closest('button,a,summary,label,[role=button]');
      var nav = !ctl || ctl.closest('nav,header,.ks-stepstrip,.modes,.bar,.deckbar,.links') || ctl.matches('a,.ks-step,.ks-nexttab,.mode');
      if (!nav) { ev.preventDefault(); ev.stopPropagation(); }
      reveal(e);
    }, true);
    document.addEventListener('keydown', function (ev) {
      if (!on) return;
      if (ev.key !== 'Enter' && ev.key !== ' ' && ev.key !== 'Spacebar') return;
      var e = ev.target;
      if (!e || !e.classList || !(e.classList.contains('en') || e.classList.contains('ks-ez-g'))) return;
      if (!applies(e) || e.classList.contains('ks-ez-show')) return;
      ev.preventDefault(); ev.stopPropagation();
      reveal(e);
    }, true);

    // ---- re-blur on the next question ----
    var NEXT_SEL = '#next,#nq,.next,[data-next],#nx,.nx,#qn,#qnext';
    document.addEventListener('click', function (ev) {
      if (!on || !ev.target || !ev.target.closest) return;
      if (ev.target.closest('#ks-ez')) return;
      var b = ev.target.closest('button,a,[role=button]');
      if (!b) return;
      // scoped page: buttons outside the scope do not re-blur its questions, except navigation between tabs
      if ((scoped || b.closest('[data-ez-skip]')) && !applies(b) && !b.closest('nav') && !b.matches('.mode')) return;
      var txt = (b.textContent || '');
      if (b.matches(NEXT_SEL) || /下一题|下一道|下一个|Next question|继续下一|再来一题|换一题/.test(txt) || b.closest('nav')) {
        setTimeout(reblur, 0);
      }
    }, false);
    function qsig() {
      var parts = [];
      document.querySelectorAll('[data-qid],.qnum,#quiz .qbox .q,#rv .qbox .q,.dq .dq2,.pq').forEach(function (e) {
        if (!applies(e)) return;
        if (!(e.offsetWidth || e.offsetHeight || e.getClientRects().length)) return;
        parts.push((e.getAttribute('data-qid') || '') + ':' + (e.textContent || '').replace(/\s+/g, ' ').slice(0, 80));
      });
      return parts.join('|');
    }
    var sig = null, pend = false;
    function checkSig() {
      pend = false;
      if (!on) return;
      busy = true;
      try { wrapAll(); } catch (e) {}
      busy = false;
      var s = qsig();
      if (sig !== null && s !== sig) reblur();
      sig = s;
    }
    try {
      new MutationObserver(function (ms) {
        if (!on || busy || pend) return;
        for (var i = 0; i < ms.length; i++) { var t = ms[i].target; if (t && t.closest && t.closest('#ks-ez,#kv-bar')) continue; pend = true; break; }
        if (pend) checkSig();   // synchronous (before paint), so English rewritten by animations never flashes unblurred
      }).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    } catch (e) {}
    window.addEventListener('hashchange', function () { if (on) reblur(); });

    // ---- toggle UI ----
    var box, btn
    function buildUI() {
      if (box || !document.body) return;
      var st = document.createElement('style'); st.id = 'ks-ez-css'; st.textContent = CSS; document.head.appendChild(st);
      box = document.createElement('div'); box.id = 'ks-ez'; box.setAttribute('data-novoice', '1');
      btn = document.createElement('button'); btn.type = 'button'; btn.className = 'ks-ez-t'; btn.setAttribute('role', 'switch');
      btn.innerHTML = '<span>🀄 中文考试模式<br><span class="ks-ez-en">Chinese-only exam mode</span></span><span class="ks-ez-sw" aria-hidden="true"></span>';
      btn.addEventListener('click', function () { setOn(!on, true); });
      box.appendChild(btn);
      var hd = document.querySelector('header');
      if (hd && hd.parentNode) hd.parentNode.insertBefore(box, hd.nextSibling); else document.body.insertBefore(box, document.body.firstChild);
      paint();
    }
    function paint() {
      if (!btn) return;
      btn.setAttribute('aria-checked', on ? 'true' : 'false');
      btn.querySelector('.ks-ez-sw').textContent = on ? '开 ON' : '关 OFF';
      btn.title = on ? '中文考试模式：开 Chinese-only exam mode: on' : '中文考试模式：关 Chinese-only exam mode: off';
    }
    function apply() {
      root.classList.toggle('ks-ez-on', on);
      busy = true;
      try { if (on) wrapAll(); else unwrapAll(); } catch (e) {}
      busy = false;
      sig = on ? qsig() : null;
      paint();
      try { window.dispatchEvent(new CustomEvent('ks-exam-zh', { detail: { on: on } })); } catch (e) {}
    }
    function setOn(v, save) {
      on = !!v;
      if (save) put(KEY, on ? '1' : '0');
      apply();
    }
    window.addEventListener('storage', function (ev) {
      if (ev.key === KEY) { var v = ev.newValue !== '0'; if (v !== on) { on = v; apply(); } }
    });

    function start() {
      buildUI();
      apply();
    }
    window.KS = window.KS || {};
    window.KS.examZh = { isOn: function (el) { return on && (el === undefined || el === null || applies(el)); }, applies: applies, set: function (v) { setOn(v, true); }, reblur: reblur, key: KEY, revealKey: RKEY };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
  })();

})();
