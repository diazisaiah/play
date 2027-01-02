// The page round the browser version: loading, music, the edges of the screen, saving when you leave, and a report for bugs.
// The game talks to it through window.wild (game/core/web.gd). Built by tools/web.sh.
window.wild = (function () {
	'use strict';
	const id = (n) => document.getElementById(n);
	const lines = [];                 // the last things the game said, for the report
	function keep(kind, words) { lines.push(kind + ' ' + String(words).slice(0, 400)); if (lines.length > 120) { lines.shift(); } }
	for (const k of ['error', 'warn', 'log']) {
		const was = console[k].bind(console);
		console[k] = function () { keep(k === 'log' ? ' ' : k === 'warn' ? '?' : '!', Array.prototype.join.call(arguments, ' ')); was.apply(null, arguments); };
	}
	window.addEventListener('error', (e) => keep('!', e.message + ' ' + (e.filename || '') + ':' + e.lineno));
	window.addEventListener('unhandledrejection', (e) => keep('!', 'promise: ' + e.reason));

	// ---- one place where all sound comes out -------------------------------------------------------------------
	// The engine's sounds and the page's music share it. A phone keeps each such place silent until you touch the screen, and the
	// engine only asks when a finger comes down, which an iPhone doesn't count; so the page wakes it, for both.
	const Out = window.AudioContext || window.webkitAudioContext;
	let sound = null, heard = 0, still = 0;
	function speakers() {
		if (!sound && Out) {
			sound = new Out();
			const end = sound.destination, most = sound.createDynamicsCompressor();      // a lot at once stays clean
			most.threshold.value = -5; most.knee.value = 4; most.ratio.value = 14; most.attack.value = 0.003; most.release.value = 0.12;
			most.connect(end);
			Object.defineProperty(sound, 'destination', { get: () => most });
		}
		return sound;
	}
	if (Out) { window.AudioContext = window.webkitAudioContext = function () { return speakers(); }; }
	try { if (navigator.audioSession) { navigator.audioSession.type = 'playback'; } } catch (e) { /* older phones don't have it */ }
	// Its clock must run. After a call or another app it can say "running" and be stuck.
	setInterval(() => {
		if (!sound || document.visibilityState === 'hidden') { return; }
		still = sound.state === 'running' && sound.currentTime === heard ? still + 1 : 0;
		heard = sound.currentTime;
	}, 1000);
	function wake() {
		if (!sound) { return; }
		if (still > 1) { still = 0; sound.suspend().then(() => sound.resume()).catch(() => {}); } else if (sound.state !== 'running') { sound.resume().catch(() => {}); }
	}

	const iphone = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
	const app = navigator.standalone === true || matchMedia('(display-mode: standalone), (display-mode: fullscreen)').matches;
	const began = performance.now();
	let ready = 0;

	// ---- how often it draws ------------------------------------------------------------------------------------
	// Evenly, every 2nd or 4th time the screen refreshes, instead of as often as the phone can: that is what makes it hot.
	const raf = window.requestAnimationFrame.bind(window);
	let gap = 0, drawn = 0, n = 0, busy = 0, since = performance.now();
	window.requestAnimationFrame = function (f) {
		return raf(function go(now) {
			if (gap && now !== drawn && now - drawn < gap) { raf(go); return; }
			if (now !== drawn) { n++; }
			drawn = now;
			const at = performance.now();
			f(now);
			busy += performance.now() - at;
		});
	};
	function pace(most) { gap = most ? 1000 / most - 5 : 0; }
	// frames a second, and how long the processor worked on each, since it was last asked
	function load_() {
		const t = performance.now(), words = (n / (t - since) * 1000).toFixed(1) + ' drawn a second, ' + (busy / Math.max(n, 1)).toFixed(1) + ' ms of work each';
		n = 0; busy = 0; since = t;
		return words;
	}
	setInterval(() => { recent = load_(); if (/watch/.test(location.search)) { console.log('PACE ' + recent); } }, 5000);
	let recent = '';

	// ---- loading -----------------------------------------------------------------------------------------------
	function bar(share) {
		id('track').className = share < 0 ? 'track slide' : 'track';
		id('bar').style.transform = share < 0 ? '' : 'translateX(' + (share * 100 - 100) + '%)';
	}
	function say(words) { id('say').textContent = words; }
	function stop(words) {
		say(words); bar(0);
		const b = id('again'); b.style.display = 'block'; b.onclick = () => location.reload();
		id('load').style.touchAction = 'auto';
	}

	// The game's files come packed in one .gz; they are unpacked straight into their place in memory, so there is never a second copy.
	async function unpack(url, packed, whole, tell) {
		const answer = await fetch(url);
		if (!answer.ok) { throw new Error('The game files could not be loaded (' + answer.status + ')'); }
		let got = 0;
		const count = new TransformStream({ transform(part, on) { got += part.byteLength; tell(Math.min(got / packed, 1)); on.enqueue(part); } });
		const out = new Uint8Array(whole);
		let at = 0;
		const from = answer.body.pipeThrough(count).pipeThrough(new DecompressionStream('gzip')).getReader();
		for (;;) {
			const { done, value } = await from.read();
			if (done) { break; }
			out.set(value, at); at += value.byteLength;
		}
		if (at !== whole) { throw new Error('The game files arrived incomplete'); }
		return out;
	}

	// The engine comes packed too (9 MB, not 36). It asks for index.wasm as always and gets it unpacked on the way.
	function engine_packed(stamp, packed, tell) {
		const was = window.fetch.bind(window);
		window.fetch = async function (what, how) {
			if (!/index\.wasm$/.test(String(what && what.url || what))) { return was(what, how); }
			const answer = await was('index.wasm.gz?' + stamp);
			if (!answer.ok) { throw new Error('The engine could not be loaded (' + answer.status + ')'); }
			let got = 0;
			const count = new TransformStream({ transform(part, on) { got += part.byteLength; tell(Math.min(got / packed, 1)); on.enqueue(part); } });
			return new Response(answer.body.pipeThrough(count).pipeThrough(new DecompressionStream('gzip')), { headers: { 'Content-Type': 'application/wasm' } });
		};
	}

	async function start(config, sizes, stamp) {
		const lack = [];
		if (!window.WebAssembly) { lack.push('WebAssembly'); }
		if (!window.DecompressionStream) { lack.push('a newer browser'); }
		if (!document.createElement('canvas').getContext('webgl2')) { lack.push('WebGL 2'); }
		if (lack.length) { stop('This browser is missing ' + lack.join(' and ') + '. Update it and try again.'); return; }
		if (iphone && !app) { id('tip').textContent = 'Best full screen: tap Share, then Add to Home Screen, and open it from there.'; }
		try {
			config.canvas = id('canvas');
			config.executable = 'index';
			config.onProgress = null;
			config.onExit = () => stop('The game was closed.');
			config.onPrintError = function () { console.error.apply(console, arguments); };
			const engine = new Engine(config);
			let a = 0, b = 0;
			const wasm = sizes.wasm, pack = sizes.pack;
			const both = () => { const k = (a * wasm + b * pack) / (wasm + pack); bar(k); say('Downloading ' + Math.round((a * wasm + b * pack) / 1048576) + ' of ' + Math.round((wasm + pack) / 1048576) + ' MB'); };
			both();
			engine_packed(stamp, wasm, (k) => { a = k; both(); });
			const files = unpack('index.pck.gz?' + stamp, pack, sizes.whole, (k) => { b = k; both(); });
			await engine.init('index');
			a = 1; both();
			const buffer = await files;
			say('Starting'); bar(-1);
			await engine.preloadFile(buffer.buffer, 'index.pck');
			await new Promise((ok) => setTimeout(ok, 60));
			await engine.start({ args: ['--main-pack', 'index.pck'], canvas: config.canvas });
			ready = performance.now() - began;
			settle();
		} catch (e) {
			keep('!', 'start: ' + (e && e.stack || e));
			stop(String(e && e.message || e));
		}
	}

	// The dark screen goes when frames come smoothly.
	function settle() {
		let last = 0, good = 0;
		(function tick(now) {
			good = last && now - last < 120 ? good + 1 : 0; last = now;
			if (good >= 6) { id('load').style.opacity = 0; id('load').style.pointerEvents = 'none'; setTimeout(() => { id('load').style.display = 'none'; }, 400); return; }
			requestAnimationFrame(tick);
		})(0);
	}

	// ---- the phone itself --------------------------------------------------------------------------------------
	// Safari must not zoom, scroll, select or go a page back while you play.
	for (const k of ['gesturestart', 'gesturechange', 'gestureend', 'dblclick', 'contextmenu', 'selectstart']) {
		document.addEventListener(k, (e) => e.preventDefault(), { passive: false });
	}
	document.addEventListener('touchmove', (e) => e.preventDefault(), { passive: false });
	document.addEventListener('touchstart', (e) => { if (e.target.id === 'canvas') { e.preventDefault(); } }, { passive: false });

	const probe = document.createElement('div');
	probe.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)';
	document.documentElement.appendChild(probe);
	// left, top, right, bottom in points, then the points across and down
	function edges() {
		const s = getComputedStyle(probe), n = (v) => parseFloat(v) || 0;
		return [n(s.paddingLeft), n(s.paddingTop), n(s.paddingRight), n(s.paddingBottom), innerWidth, innerHeight].join(' ');
	}

	let lock = null;
	function awake() {
		if (navigator.wakeLock && !lock && document.visibilityState === 'visible') {
			lock = 1;
			navigator.wakeLock.request('screen').then((l) => { lock = l; l.addEventListener('release', () => { lock = null; }); }, () => { lock = null; });
		}
	}

	let away = null;                  // the game's own function: pause and save
	function gone() {
		if (away) { try { away([]); } catch (e) { keep('!', 'away: ' + e); } }
		if (window.wildFS) { window.wildFS.sync(); }
		if (sound) { for (const k in songs) { if (songs[k].el) { songs[k].el.pause(); } } sound.suspend(); }
	}
	function back() {
		wake();
		for (const k in songs) { if (songs[k].el) { songs[k].el.play().catch(() => {}); } }
		awake();
	}
	document.addEventListener('visibilitychange', () => (document.visibilityState === 'hidden' ? gone() : back()));
	window.addEventListener('pagehide', gone);

	// ---- music -------------------------------------------------------------------------------------------------
	// Songs are streamed (two players that take turns), so a song never sits unpacked in memory. The sounds of the air are short loops.
	let players = [], songs = {}, blessed = false;
	const QUIET = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=';
	function open() {
		if (players.length) { return; }
		speakers();
		for (let i = 0; i < 3; i++) {
			const el = new Audio(); el.preload = 'auto'; el.playsInline = true;
			const gain = sound.createGain(); gain.gain.value = 0;
			sound.createMediaElementSource(el).connect(gain); gain.connect(sound.destination);
			players.push({ el, gain, key: '' });
		}
	}
	// A phone only lets a player make sound once it was started by a touch: all three are, on the first one.
	function bless() {
		open(); awake(); wake();
		if (blessed) { return; }
		blessed = true;
		for (const p of players) {
			if (p.key === '') { p.el.src = QUIET; p.el.play().catch(() => {}); } else { p.el.play().catch(() => {}); }
		}
		for (const k in songs) { if (songs[k].el) { songs[k].el.play().catch(() => {}); } }
	}
	for (const k of ['touchend', 'pointerup', 'mousedown', 'click', 'keydown']) { window.addEventListener(k, bless, { capture: true, passive: true }); }

	function play(key, url, at, twice) {
		try {
			open();
			if (songs[key]) { return; }
			const p = players.find((q) => q.key === '') || players.reduce((a, b) => (b.gain.gain.value < a.gain.gain.value ? b : a));
			if (p.key !== '') { end(p.key); }
			p.key = key; p.gain.gain.value = 0;
			p.el.src = url; p.el.loop = !!twice;
			if (at > 0) { p.el.addEventListener('loadedmetadata', () => { p.el.currentTime = at; }, { once: true }); }
			p.el.play().catch(() => {});
			songs[key] = p;
		} catch (e) { keep('!', 'song: ' + e); }
	}
	// Seconds a song still has. -1: it is over. -2: it is still coming over the network (or the phone stopped it: then it is started again).
	function left(key) {
		const p = songs[key];
		if (!p || !p.el) { return -1; }
		if (p.el.ended || p.el.error) { return -1; }
		if (p.el.paused && blessed && document.visibilityState === 'visible') { p.el.play().catch(() => {}); }
		if (p.el.paused || p.el.readyState < 3 || !p.el.duration) { return -2; }
		return p.el.duration - p.el.currentTime;
	}
	async function air(key, url) {
		try {
			open();
			if (songs[key]) { return; }
			const gain = sound.createGain(); gain.gain.value = 0; gain.connect(sound.destination);
			const s = songs[key] = { gain };
			const raw = await sound.decodeAudioData(await (await fetch(url)).arrayBuffer());
			if (songs[key] !== s) { return; }
			// its end is blended into its start, so you don't hear it go round
			const n = Math.floor(raw.sampleRate * 0.6), long = raw.length - n;
			const whole = sound.createBuffer(raw.numberOfChannels, long, raw.sampleRate);
			for (let c = 0; c < raw.numberOfChannels; c++) {
				const from = raw.getChannelData(c), to = whole.getChannelData(c);
				to.set(from.subarray(0, long));
				for (let i = 0; i < n; i++) { const k = i / n; to[i] = from[i] * Math.sqrt(k) + from[long + i] * Math.sqrt(1 - k); }
			}
			s.node = sound.createBufferSource(); s.node.buffer = whole; s.node.loop = true; s.node.connect(gain); s.node.start();
		} catch (e) { keep('!', 'air: ' + e); }
	}
	function loud(key, much) { const p = songs[key]; if (p) { p.gain.gain.setTargetAtTime(much, sound.currentTime, 0.03); } }
	function end(key) {
		const p = songs[key];
		if (!p) { return; }
		delete songs[key];
		if (p.el) { p.el.pause(); p.key = ''; p.gain.gain.value = 0; } else { if (p.node) { p.node.stop(); } p.gain.disconnect(); }
	}

	// ---- short sounds ------------------------------------------------------------------------------------------
	// Every effect is unpacked once while the title shows and kept here. The players stand ready, already connected, so starting a
	// sound is next to no work: the engine's own way unpacks a sound the moment you first hear it, and builds ten parts for each one.
	const MOST = 14, made = [];
	let ways = null, count = 0, hum = null;
	// The engine keeps its sounds as QOA (qoaformat.org): 20 samples in 8 bytes, each guessed from the four before it.
	function unqoa(b) {
		const steps = [1, 7, 21, 45, 84, 138, 211, 304, 421, 562, 731, 928, 1157, 1419, 1715, 2048].map((s) => [0.75, 2.5, 4.5, 7].flatMap((k) => { const v = Math.floor(s * k + 0.5); return [v, -v]; }));
		const d = new DataView(b.buffer, b.byteOffset, b.byteLength), total = d.getUint32(4), out = new Float32Array(total);
		if (d.getUint32(0) !== 0x716f6166 || d.getUint8(8) !== 1) { throw new Error('not a sound'); }
		const rate = d.getUint32(8) & 0xffffff, h = new Int32Array(4), w = new Int32Array(4);
		for (let p = 8, n = 0; n < total;) {
			const many = d.getUint16(p + 4); p += 8;
			if (!many) { break; }
			for (let i = 0; i < 4; i++) { h[i] = d.getInt16(p + i * 2); w[i] = d.getInt16(p + 8 + i * 2); }
			p += 16;
			for (let k = 0; k < many; k += 20, p += 8) {
				let hi = d.getUint32(p), lo = d.getUint32(p + 4);
				const step = steps[hi >>> 28];
				hi = (hi << 4) | (lo >>> 28); lo <<= 4;
				for (let i = Math.min(20, many - k); i > 0; i--) {
					const r = step[hi >>> 29], guess = (Math.imul(h[0], w[0]) + Math.imul(h[1], w[1]) + Math.imul(h[2], w[2]) + Math.imul(h[3], w[3])) >> 13;
					const s = Math.max(-32768, Math.min(32767, guess + r)), by = r >> 4;
					hi = (hi << 3) | (lo >>> 29); lo <<= 3;
					for (let j = 0; j < 4; j++) { w[j] += h[j] < 0 ? -by : by; }
					h[0] = h[1]; h[1] = h[2]; h[2] = h[3]; h[3] = s;
					out[n++] = s / 32768;
				}
			}
		}
		return { rate, out };
	}
	function sfx_give(i, packed) {
		try {
			speakers();
			const { rate, out } = unqoa(Uint8Array.from(atob(packed), (c) => c.charCodeAt(0)));
			const b = sound.createBuffer(1, out.length, rate);
			b.copyToChannel(out, 0);
			made[i] = b;
		} catch (e) { keep('!', 'sound ' + i + ': ' + e); }
	}
	// Two groups: effects, and machines (which also go through effects).
	function groups() {
		if (ways) { return; }
		const all = sound.createGain(), machines = sound.createGain();
		all.connect(sound.destination); machines.connect(all);
		ways = [all, machines].map((way) => ({ way, voices: Array.from({ length: MOST }, () => {
			const v = { no: 0, src: null, loud: sound.createGain(), side: sound.createStereoPanner() };
			v.loud.connect(v.side); v.side.connect(way);
			return v;
		}) }));
	}
	function sfx_loud(effects, machines) { if (speakers()) { groups(); ways[0].way.gain.value = effects; ways[1].way.gain.value = machines; } }
	function rest(v) { if (v.src) { v.src.onended = null; v.src.disconnect(); v.src = null; v.no = 0; } }
	// Returns a number to move it with, 0 if it can't be heard.
	function sfx(i, machine, rate, loud, side) {
		if (!made[i] || !sound || sound.state !== 'running') { return 0; }
		groups();
		const l = ways[machine].voices;
		let v = l[0];
		for (const q of l) { if (!q.src) { v = q; break; } if (q.no < v.no) { v = q; } }      // all busy: the oldest makes room
		if (v.src) { v.src.stop(); rest(v); }
		v.loud.gain.cancelScheduledValues(0); v.side.pan.cancelScheduledValues(0);
		v.loud.gain.value = loud; v.side.pan.value = side;
		const s = v.src = sound.createBufferSource();
		s.buffer = made[i]; s.playbackRate.value = rate; s.connect(v.loud);
		s.onended = () => rest(v);
		s.start();
		v.no = ++count;
		return v.no;
	}
	function sfx_move(no, machine, loud, side) {
		const v = ways && ways[machine].voices.find((q) => q.no === no);
		if (v) { v.loud.gain.setTargetAtTime(loud, sound.currentTime, 0.04); v.side.pan.setTargetAtTime(side, sound.currentTime, 0.04); }
	}
	// The machine you ride: goes round and round until loud is 0.
	function sfx_hum(i, rate, loud) {
		if (!made[i] || !sound) { return; }
		if (loud <= 0) { if (hum) { hum.src.stop(); hum.src.disconnect(); hum.loud.disconnect(); hum = null; } return; }
		if (!hum) {
			groups();
			hum = { src: sound.createBufferSource(), loud: sound.createGain() };
			hum.src.buffer = made[i]; hum.src.loop = true; hum.loud.gain.value = 0;
			hum.src.connect(hum.loud); hum.loud.connect(ways[1].way); hum.src.start();
		}
		hum.src.playbackRate.setTargetAtTime(rate, sound.currentTime, 0.05); hum.loud.gain.setTargetAtTime(loud, sound.currentTime, 0.05);
	}

	// ---- for bug reports ---------------------------------------------------------------------------------------
	function report(words) {
		const gl = id('canvas').getContext('webgl2'), more = gl && gl.getExtension('WEBGL_debug_renderer_info');
		return ['Wildware browser report', new Date().toISOString(), navigator.userAgent,
			'screen ' + innerWidth + 'x' + innerHeight + ' at ' + devicePixelRatio + ', edges ' + edges() + (app ? ', from the home screen' : ', in the browser'),
			'graphics ' + (gl ? gl.getParameter(more ? more.UNMASKED_RENDERER_WEBGL : gl.RENDERER) : 'none') + (gl && gl.isContextLost() ? ' LOST' : ''),
			'loaded in ' + Math.round(ready / 100) / 10 + ' s, played ' + Math.round((performance.now() - began) / 60000) + ' min', recent, 'sound ' + (sound ? sound.state + ' ' + sound.sampleRate + (still > 1 ? ' STUCK' : '') : 'none') + ', sounds ' + made.length + ' played ' + count + ', songs ' + Object.keys(songs).map((k) => k + ' ' + Math.round(left(k))).join(', '), words, '', 'last lines:'].concat(lines.slice(-60)).join('\n');
	}
	function copy(words) {
		const text = report(words);
		const old = () => {
			const t = document.createElement('textarea'); t.value = text; t.style.cssText = 'position:fixed;top:0;opacity:0;-webkit-user-select:text;user-select:text';
			document.body.appendChild(t); t.select(); t.setSelectionRange(0, text.length); document.execCommand('copy'); t.remove();
		};
		if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(text).catch(old); } else { old(); }
	}
	id('canvas').addEventListener('webglcontextlost', () => { gone(); id('load').style.cssText = 'display:flex;opacity:1'; stop('The phone ran out of graphics memory. Your game was saved.'); });

	return { start, pace, edges, play, air, loud, left, end, sfx, sfx_give, sfx_loud, sfx_move, sfx_hum, copy, report, lines, iphone, app, set away(f) { away = f; } };
})();
