/* صلاتي — وحدة الجدولة الموحّدة للأذان (PWA + Capacitor)
   الهدف: مصدر واحد للمواقيت، طوابع زمنية مطلقة (epoch)، حالات تشغيل صريحة،
   ومنع التكرار بين مسار الويب والمسار الأصلي. لا تعتمد على فتح صفحة adhan.html. */
(function () {
    'use strict';

    if (window.SalatSchedule) return;

    var K = {
        place: 'salat_qibla_location',
        choice: 'salat_adhan_choice',
        src: 'salat_adhan_src',
        volume: 'salat_adhan_volume',
        cache: 'salat_schedule_v3',
        legacyCache: 'salat_adhan_times_cache',
        runtime: 'salat_adhan_runtime_v3',
        native: 'salat_native_schedule_v3',
        last: 'salat_adhan_lastplayed'
    };

    var PRAYERS = ['fajr', 'dhuhr', 'asr', 'maghrib', 'isha'];
    var NAMES = { fajr: 'الفجر', dhuhr: 'الظهر', asr: 'العصر', maghrib: 'المغرب', isha: 'العشاء' };
    var GRACE_MS = 5 * 60 * 1000;
    var MAX_ATTEMPTS = 2;
    var RETRY_DELAYS = [15000, 30000];

    var CDN = 'https://cdn.jsdelivr.net/gh/Kiwifu/adhan-mp3@main/';
    var RAW = 'https://raw.githubusercontent.com/Kiwifu/adhan-mp3/main/';
    var DEFAULT_FILE = 'Ali_Ibn_Ahmad_Mala_4_-_Al_Haram_Al_Maki_(علي_بن_أحمد_ملا_-_الحرم_المكي).mp3';

    var TZ_BY_KEY = {
        algiers: 'Africa/Algiers', oran: 'Africa/Algiers', constantine: 'Africa/Algiers',
        annaba: 'Africa/Algiers', setif: 'Africa/Algiers',
        cairo: 'Africa/Cairo', alexandria: 'Africa/Cairo',
        makkah: 'Asia/Riyadh', madinah: 'Asia/Riyadh', riyadh: 'Asia/Riyadh', jeddah: 'Asia/Riyadh',
        dubai: 'Asia/Dubai', abudhabi: 'Asia/Dubai', doha: 'Asia/Qatar',
        kuwait: 'Asia/Kuwait', manama: 'Asia/Bahrain', muscat: 'Asia/Muscat',
        amman: 'Asia/Amman', beirut: 'Asia/Beirut', damascus: 'Asia/Damascus',
        baghdad: 'Asia/Baghdad', khartoum: 'Africa/Khartoum',
        tunis: 'Africa/Tunis', casablanca: 'Africa/Casablanca', rabat: 'Africa/Casablanca',
        nouakchott: 'Africa/Nouakchott', istanbul: 'Europe/Istanbul',
        london: 'Europe/London', paris: 'Europe/Paris', newyork: 'America/New_York',
        jerusalem: 'Asia/Jerusalem', islamabad: 'Asia/Karachi', delhi: 'Asia/Kolkata',
        jakarta: 'Asia/Jakarta'
    };

    var audio = null;
    var audioCtx = null;
    var unlocked = false;
    var booted = false;
    var permissionWarned = false;
    var playing = null;
    var nativeRetryTimer = null;

    function lsGet(key, fallback) {
        try {
            var raw = localStorage.getItem(key);
            return raw ? JSON.parse(raw) : fallback;
        } catch (e) { return fallback; }
    }

    function lsSet(key, value) {
        try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) {}
    }

    function nativeApp() {
        try {
            return (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.SalatNative) || null;
        } catch (e) { return null; }
    }

    function pad2(n) { return String(n).padStart(2, '0'); }

    function emit(name, detail) {
        try { document.dispatchEvent(new CustomEvent(name, { detail: detail || {} })); } catch (e) {}
    }

    function getPlace() {
        var p = lsGet(K.place, null) || {};
        return {
            key: p.key || 'algiers',
            lat: typeof p.lat === 'number' ? p.lat : 36.7538,
            lng: typeof p.lng === 'number' ? p.lng : 3.0588,
            tz: typeof p.tz === 'number' ? p.tz : 1,
            tzIana: p.tzIana || null,
            name: p.name || 'الجزائر، الجزائر'
        };
    }

    function getIana(place) {
        if (place && place.tzIana) return place.tzIana;
        if (!place) return null;
        if (TZ_BY_KEY[place.key]) return TZ_BY_KEY[place.key];
        if (place.key && String(place.key).indexOf('dz') === 0) return 'Africa/Algiers';
        return null;
    }

    /* أجزاء التاريخ/الوقت داخل المنطقة الزمنية المطلوبة */
    function zonedParts(date, tz, tzOffsetHours) {
        if (tz) {
            try {
                var dtf = new Intl.DateTimeFormat('en-GB', {
                    timeZone: tz, hourCycle: 'h23',
                    year: 'numeric', month: '2-digit', day: '2-digit',
                    hour: '2-digit', minute: '2-digit', second: '2-digit'
                });
                var parts = {};
                dtf.formatToParts(date).forEach(function (p) { parts[p.type] = p.value; });
                return {
                    y: +parts.year, mo: +parts.month, d: +parts.day,
                    h: +parts.hour % 24, mi: +parts.minute, s: +parts.second
                };
            } catch (e) { /*fallback*/ }
        }
        var off = (typeof tzOffsetHours === 'number') ? tzOffsetHours : 0;
        var u = new Date(date.getTime() + off * 3600000);
        return {
            y: u.getUTCFullYear(), mo: u.getUTCMonth() + 1, d: u.getUTCDate(),
            h: u.getUTCHours(), mi: u.getUTCMinutes(), s: u.getUTCSeconds()
        };
    }

    function dayKey(parts) {
        return parts.y + '-' + pad2(parts.mo) + '-' + pad2(parts.d);
    }

    function offsetMsAt(date, tz) {
        var p = zonedParts(date, tz, 0);
        var asUTC = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s);
        return asUTC - Math.floor(date.getTime() / 1000) * 1000;
    }

    /* تحويل وقت محلي في منطقة زمنية إلى epoch ms مع دعم DST */
    function zonedEpoch(y, mo, d, h, mi, tz, fallbackOffsetHours) {
        var wall = Date.UTC(y, mo - 1, d, h, mi, 0);
        if (!tz) return wall - (fallbackOffsetHours || 0) * 3600000;
        var offset = offsetMsAt(new Date(wall), tz);
        var epoch = wall - offset;
        for (var i = 0; i < 3; i++) {
            var next = offsetMsAt(new Date(epoch), tz);
            if (next === offset) break;
            offset = next;
            epoch = wall - offset;
        }
        return epoch;
    }

    function toSlot(h) {
        if (h === null || h === undefined || isNaN(h)) return null;
        var hours = Math.floor(h);
        var mins = Math.floor((h - hours) * 60);
        if (mins < 0) { mins += 60; hours -= 1; }
        if (hours < 0) hours += 24;
        if (hours >= 24) hours -= 24;
        return { h: hours, m: mins, str: pad2(hours) + ':' + pad2(mins) };
    }

    function localCalc(y, mo, d, lat, lng, tzOff) {
        var date = new Date(y, mo - 1, d);
        var start = new Date(date.getFullYear(), 0, 0);
        var dayOfYear = Math.floor((date - start) / 86400000);
        var declination = -23.44 * Math.cos((360 / 365) * (dayOfYear + 10) * Math.PI / 180);
        var b = (360 / 365) * (dayOfYear - 81) * Math.PI / 180;
        var eqTime = 9.87 * Math.sin(2 * b) - 7.53 * Math.cos(b) - 1.5 * Math.sin(b);
        var solarNoon = 12 - (lng / 15) - (eqTime / 60) + tzOff;

        function hourAngle(angleDeg) {
            var latR = lat * Math.PI / 180;
            var decR = declination * Math.PI / 180;
            var cosH = (-Math.sin(angleDeg * Math.PI / 180) - Math.sin(latR) * Math.sin(decR)) /
                (Math.cos(latR) * Math.cos(decR));
            if (cosH > 1 || cosH < -1) return null;
            return Math.acos(cosH) * 180 / Math.PI / 15;
        }

        var fajrHA = hourAngle(18);
        var sunriseHA = hourAngle(0.833);
        var ishaHA = hourAngle(17);
        var asrAngle = -Math.atan(1 / (1 + Math.tan(Math.abs(lat - declination) * Math.PI / 180))) * 180 / Math.PI;
        var asrHA = hourAngle(asrAngle);

        var raw = {
            fajr: fajrHA ? solarNoon - fajrHA : null,
            sunrise: sunriseHA ? solarNoon - sunriseHA : null,
            dhuhr: solarNoon + 0.05,
            asr: asrHA ? solarNoon + asrHA : null,
            maghrib: sunriseHA ? solarNoon + sunriseHA : null,
            isha: ishaHA ? solarNoon + ishaHA : null
        };
        var out = {};
        Object.keys(raw).forEach(function (k) { out[k] = toSlot(raw[k]); });
        return out;
    }

    function parseApiTimings(raw) {
        var map = { Fajr: 'fajr', Sunrise: 'sunrise', Dhuhr: 'dhuhr', Asr: 'asr', Maghrib: 'maghrib', Isha: 'isha' };
        var out = {};
        Object.keys(map).forEach(function (k) {
            var m = String(raw[k] || '').split(' ')[0].replace(/\(.*?\)/g, '').match(/(\d{1,2}):(\d{2})/);
            out[map[k]] = m ? { h: +m[1] % 24, m: +m[2], str: pad2(+m[1] % 24) + ':' + m[2] } : null;
        });
        return out;
    }

    function fetchDay(dateObj, place) {
        var dateStr = pad2(dateObj.getUTCDate()) + '-' + pad2(dateObj.getUTCMonth() + 1) + '-' + dateObj.getUTCFullYear();
        var url = 'https://api.aladhan.com/v1/timings/' + dateStr +
            '?latitude=' + place.lat + '&longitude=' + place.lng + '&method=3';
        var ctrl = ('AbortController' in window) ? new AbortController() : null;
        var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, 9000);
        var opts = ctrl ? { signal: ctrl.signal } : {};
        return fetch(url, opts).then(function (res) {
            clearTimeout(timer);
            if (!res.ok) throw new Error('HTTP ' + res.status);
            return res.json();
        }).then(function (data) {
            clearTimeout(timer);
            if (!data || data.code !== 200 || !data.data || !data.data.timings) throw new Error('bad response');
            return {
                timings: parseApiTimings(data.data.timings),
                tzIana: (data.data.meta && data.data.meta.timezone) || null,
                hijri: (data.data.date && data.data.date.hijri) || null,
                source: 'api'
            };
        }).catch(function () {
            clearTimeout(timer);
            return {
                timings: localCalc(dateObj.getUTCFullYear(), dateObj.getUTCMonth() + 1, dateObj.getUTCDate(),
                    place.lat, place.lng, place.tz),
                tzIana: null,
                hijri: null,
                source: 'local'
            };
        });
    }

    function loadCache() { return lsGet(K.cache, null); }

    function cacheUsable(cache, place, todayKey, tomorrowKey) {
        if (!cache || !cache.days || !cache.place) return false;
        if (cache.place.key !== place.key || Math.abs((cache.place.lat || 0) - place.lat) > 0.01 ||
            Math.abs((cache.place.lng || 0) - place.lng) > 0.01) return false;
        return !!(cache.days[todayKey] && cache.days[tomorrowKey]);
    }

    function refresh(force) {
        force = !!force;
        var place = getPlace();
        var tz = getIana(place);
        var nowParts = zonedParts(new Date(), tz, place.tz);
        var todayKey = dayKey(nowParts);
        var t = new Date(Date.UTC(nowParts.y, nowParts.mo - 1, nowParts.d + 1));
        var tomorrowKey = dayKey({ y: t.getUTCFullYear(), mo: t.getUTCMonth() + 1, d: t.getUTCDate() });
        var cached = loadCache();

        if (!force && cacheUsable(cached, place, todayKey, tomorrowKey)) {
            buildEvents(cached, place, tz);
            syncNative();
            return Promise.resolve(cached);
        }

        return Promise.all([fetchDay(new Date(Date.UTC(nowParts.y, nowParts.mo - 1, nowParts.d)), place),
                            fetchDay(new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate())), place)])
            .then(function (results) {
                var days = {};
                days[todayKey] = results[0];
                days[tomorrowKey] = results[1];
                var next = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() + 1));
                days[dayKey({ y: next.getUTCFullYear(), mo: next.getUTCMonth() + 1, d: next.getUTCDate() })] = results[1];

                var cache = {
                    generatedAt: Date.now(),
                    place: { key: place.key, lat: place.lat, lng: place.lng, tz: place.tz, tzIana: tz, name: place.name },
                    days: days
                };
                lsSet(K.cache, cache);

                /* توافق مع缓存 القديم الذي تقرأه صفحة adhan.html */
                lsSet(K.legacyCache, {
                    dayKey: todayKey,
                    lat: place.lat,
                    lng: place.lng,
                    tzIana: results[0].tzIana || tz,
                    hijri: results[0].hijri,
                    timings: results[0].timings
                });

                buildEvents(cache, place, results[0].tzIana || tz);
                syncNative();
                return cache;
            })
            .catch(function () {
                if (cacheUsable(cached, place, todayKey, tomorrowKey)) {
                    buildEvents(cached, place, tz);
                    syncNative();
                    return cached;
                }
                return null;
            });
    }

    function buildEvents(cache, place, tz) {
        if (!cache || !cache.days) return [];
        var runtime = lsGet(K.runtime, {}) || {};
        var events = [];
        Object.keys(cache.days).forEach(function (dk) {
            var day = cache.days[dk];
            if (!day || !day.timings) return;
            var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dk);
            if (!m) return;
            PRAYERS.forEach(function (key) {
                var t = day.timings[key];
                if (!t) return;
                var at = zonedEpoch(+m[1], +m[2], +m[3], t.h, t.m, tz, place.tz);
                var id = dk + '|' + key;
                var st = runtime[id] || { status: 'scheduled', attempts: 0 };
                events.push({
                    id: id,
                    key: key,
                    name: NAMES[key] || key,
                    date: dk,
                    time: t.str,
                    at: at,
                    city: place.name,
                    tz: tz || ('UTC' + (place.tz >= 0 ? '+' : '') + place.tz),
                    status: st.status || 'scheduled',
                    attempts: st.attempts || 0
                });
            });
        });
        events.sort(function (a, b) { return a.at - b.at; });
        cache.events = events;
        lsSet(K.cache, cache);
        return events;
    }

    function getSrc() {
        var src = lsGet(K.src, null);
        if (typeof src === 'string' && src.indexOf('http') === 0) return src;
        return CDN + encodeURIComponent(DEFAULT_FILE);
    }

    function mark(id, status, extra) {
        var all = lsGet(K.runtime, {}) || {};
        var cur = all[id] || { attempts: 0, status: 'scheduled' };
        cur.status = status;
        cur.updatedAt = Date.now();
        if (extra) Object.keys(extra).forEach(function (k) { cur[k] = extra[k]; });
        all[id] = cur;
        lsSet(K.runtime, all);
        emit('salat:status', { id: id, status: status, state: cur });
        return cur;
    }

    function getRuntime(id) {
        return (lsGet(K.runtime, {}) || {})[id] || null;
    }

    function isTerminal(status) {
        return status === 'completed' || status === 'failed';
    }

    function nativeState() {
        var s = lsGet(K.native, null);
        return !!(s && s.active);
    }

    function syncNative(force) {
        var nb = nativeApp();
        if (!nb || typeof nb.scheduleAlarms !== 'function') {
            lsSet(K.native, { active: false, reason: 'no-native', at: Date.now() });
            if (!nativeRetryTimer) {
                nativeRetryTimer = setTimeout(function () {
                    nativeRetryTimer = null;
                    syncNative(true);
                }, 2500);
            }
            return Promise.resolve(false);
        }

        var cache = loadCache();
        var events = (cache && cache.events) || [];
        var src = getSrc();
        var signature = src + '|' + events.map(function (e) { return e.id + '@' + e.at; }).join(',');
        var prior = lsGet(K.native, null);

        /* التنقل بين الصفحات لا يجب أن يلغي ويعيد جدولة المنبهات بلا سبب */
        if (!force && prior && prior.signature === signature && Date.now() - prior.at < 30000) {
            checkPermissions(prior);
            return Promise.resolve(!!prior.active);
        }

        var alarms = events.map(function (e) {
            return {
                id: e.id,
                key: e.key,
                title: 'حان الآن وقت ' + e.name,
                at: e.at,
                src: src,
                city: e.city,
                tz: e.tz,
                date: e.date,
                time: e.time,
                status: e.status
            };
        });

        return Promise.resolve(nb.scheduleAlarms({ alarms: alarms })).then(function (res) {
            var active = !!(res && res.scheduled > 0);
            lsSet(K.native, {
                active: active,
                exact: !!(res && res.exact),
                scheduled: res ? res.scheduled : 0,
                signature: signature,
                at: Date.now()
            });
            if (active) {
                events.forEach(function (e) {
                    var st = getRuntime(e.id);
                    if (!st || st.status === 'scheduled') mark(e.id, 'scheduled', { source: 'native' });
                });
            }
            checkPermissions(res);
            return active;
        }).catch(function () {
            lsSet(K.native, { active: false, reason: 'schedule-failed', at: Date.now() });
            return false;
        });
    }

    function checkPermissions(result) {
        if (permissionWarned) return;
        var nb = nativeApp();
        if (!nb || typeof nb.state !== 'function') return;
        Promise.resolve(nb.state()).then(function (r) {
            if (!r) return;
            if (r.granted === false || (typeof r.exact === 'boolean' && r.exact === false)) {
                permissionWarned = true;
                emit('salat:permission', {
                    granted: r.granted,
                    exact: r.exact,
                    message: 'فعّل الإشعارات وصلاحية "المنبهات والتذكيرات" من إعدادات النظام لضمان الأذان'
                });
            }
        }).catch(function () {});
    }

    function ensureAudio() {
        if (audio) return audio;
        try {
            audio = new Audio();
            audio.preload = 'auto';
            audio.setAttribute('playsinline', '');
            var v = localStorage.getItem(K.volume);
            audio.volume = (v !== null && !isNaN(+v)) ? Math.max(0, Math.min(1, (+v) / 100)) : 0.8;
            audio.addEventListener('ended', function () {
                if (playing) {
                    mark(playing.id, 'completed', { completedAt: Date.now() });
                    emit('salat:playback', { status: 'completed', id: playing.id });
                    playing = null;
                }
            });
            audio.addEventListener('error', function () {
                if (playing) {
                    mark(playing.id, 'failed', { failedAt: Date.now(), error: 'audio-error' });
                    emit('salat:playback', { status: 'failed', id: playing.id });
                    playing = null;
                }
            });
        } catch (e) { audio = null; }
        return audio;
    }

    function unlockAudio() {
        if (unlocked) return;
        unlocked = true;
        try {
            var AC = window.AudioContext || window.webkitAudioContext;
            if (AC) {
                audioCtx = audioCtx || new AC();
                if (audioCtx.state === 'suspended') audioCtx.resume().catch(function () {});
            }
            var a = ensureAudio();
            if (a && a.paused) {
                a.muted = true;
                var pr = a.play();
                if (pr && pr.then) {
                    pr.then(function () { a.pause(); a.currentTime = 0; a.muted = false; })
                      .catch(function () { a.muted = false; });
                } else { a.muted = false; }
            }
        } catch (e) {}
        document.removeEventListener('pointerdown', unlockAudio);
        document.removeEventListener('keydown', unlockAudio);
        document.removeEventListener('touchstart', unlockAudio);
    }

    function playAdhan(e, retryIndex) {
        retryIndex = retryIndex || 0;
        var a = ensureAudio();
        if (!a) { mark(e.id, 'failed', { error: 'no-audio' }); return; }

        try { a.pause(); a.currentTime = 0; } catch (err) {}
        a.src = getSrc();
        a.load();
        playing = e;

        var pr;
        try { pr = a.play(); } catch (err) { pr = Promise.reject(err); }
        Promise.resolve(pr).then(function () {
            mark(e.id, 'started', { startedAt: Date.now(), attempts: retryIndex + 1, source: 'web' });
            emit('salat:playback', { status: 'started', id: e.id });
        }).catch(function (err) {
            if (retryIndex === 0 && a.src !== RAW + encodeURIComponent(DEFAULT_FILE)) {
                try {
                    a.src = RAW + encodeURIComponent(DEFAULT_FILE);
                    a.load();
                    var p2 = a.play();
                    Promise.resolve(p2).then(function () {
                        mark(e.id, 'started', { startedAt: Date.now(), attempts: 1, source: 'web', fallback: 'raw' });
                        emit('salat:playback', { status: 'started', id: e.id });
                    }).catch(function () { handlePlayFailure(e, retryIndex, err); });
                    return;
                } catch (err2) { /* handle below */ }
            }
            handlePlayFailure(e, retryIndex, err);
        });
    }

    function handlePlayFailure(e, retryIndex, err) {
        playing = null;
        var st = mark(e.id, 'failed', {
            failedAt: Date.now(),
            attempts: retryIndex + 1,
            error: err && err.name ? err.name : 'play-error'
        });
        emit('salat:playback', { status: 'failed', id: e.id });
        if (err && err.name === 'NotAllowedError') {
            emit('salat:permission', {
                audio: true,
                message: 'اضغط أي مكان في التطبيق مرة واحدة لتفعيل صوت الأذان'
            });
        }
        var attempts = st.attempts || 1;
        if (attempts <= MAX_ATTEMPTS && Date.now() - e.at < 10 * 60 * 1000) {
            setTimeout(function () {
                var cur = getRuntime(e.id);
                if (!cur || cur.status !== 'failed') return;
                mark(e.id, 'retrying', { attempts: attempts + 1 });
                playAdhan(e, attempts);
            }, RETRY_DELAYS[Math.min(retryIndex, RETRY_DELAYS.length - 1)]);
        }
    }

    function notify(e) {
        if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
        var opts = {
            body: 'الأذان عند ' + e.time + ' — ' + e.city,
            tag: 'salat-adhan-' + e.id,
            icon: 'icons/icon-192.png',
            badge: 'icons/icon-192.png'
        };
        var title = 'حان الآن وقت أذان ' + e.name;
        var fallback = function () { try { new Notification(title, opts); } catch (err) {} };
        if ('serviceWorker' in navigator) {
            navigator.serviceWorker.ready.then(function (reg) {
                reg.showNotification(title, opts).catch(fallback);
            }).catch(fallback);
        } else { fallback(); }
    }

    function readNativePlayback() {
        var nb = nativeApp();
        if (!nb || typeof nb.playbackState !== 'function') return;
        Promise.resolve(nb.playbackState()).then(function (r) {
            if (!r || !r.id || !r.status) return;
            var map = { triggered: 'triggered', retrying: 'retrying', started: 'started', completed: 'completed', failed: 'failed' };
            if (map[r.status]) mark(r.id, map[r.status], { source: 'native', at: r.at });
        }).catch(function () {});
    }

    function checkNow() {
        var cache = loadCache();
        var events = (cache && cache.events) || buildEvents(cache, getPlace(), getIana(getPlace()));
        if (!events || !events.length) return;

        var now = Date.now();
        var native = nativeState();

        events.forEach(function (e) {
            var rt = getRuntime(e.id);
            var st = rt ? rt.status : 'scheduled';
            if (isTerminal(st)) return;
            if (now < e.at || now - e.at > GRACE_MS) return;

            if (native) {
                if (st === 'scheduled') mark(e.id, 'triggered', { source: 'native', triggeredAt: now });
                readNativePlayback();
                return;
            }

            if (st === 'triggered' || st === 'started' || st === 'retrying') return;
            mark(e.id, 'triggered', { source: 'web', triggeredAt: now });
            notify(e);
            playAdhan(e, 0);
        });
    }

    function boot() {
        if (booted) return;
        booted = true;

        ensureAudio();
        document.addEventListener('pointerdown', unlockAudio, { once: true });
        document.addEventListener('keydown', unlockAudio, { once: true });
        document.addEventListener('touchstart', unlockAudio, { once: true });

        document.addEventListener('salat:playback', function (ev) {
            if (ev.detail && ev.detail.status === 'started') emit('salat:stop-page-audio', {});
        });

        try {
            if (!localStorage.getItem(K.src)) localStorage.setItem(K.src, getSrc());
        } catch (e) {}

        readNativePlayback();
        refresh(false);
        setInterval(checkNow, 1000);

        document.addEventListener('visibilitychange', function () {
            if (!document.hidden) { readNativePlayback(); checkNow(); refresh(false); }
        });
        window.addEventListener('focus', function () { readNativePlayback(); checkNow(); });

        setTimeout(checkPermissions, 2500);
    }

    window.SalatSchedule = {
        boot: boot,
        refresh: refresh,
        syncNative: syncNative,
        checkNow: checkNow,
        mark: mark,
        getRuntime: getRuntime,
        getSrc: getSrc,
        notify: notify,
        events: function () { return scheduledEvents(); },
        nativeActive: nativeState
    };

    /* ===== نظام التذكيرات: ثلاثة مسارات منفصلة تعتمد نفس مصدر المواقيت ===== */

    function scheduledEvents() {
        var c = loadCache();
        return (c && c.events) || [];
    }

    function notifyNative() {
        try {
            return (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.SalatNotify) || null;
        } catch (e) { return null; }
    }

    function minutesAr(n) {
        n = Math.max(1, Math.floor(n));
        if (n === 1) return 'دقيقة واحدة';
        if (n === 2) return 'دقيقتان';
        if (n >= 3 && n <= 10) return n + ' دقائق';
        return n + ' دقيقة';
    }

    function buildReminderEvents(cfg) {
        cfg = cfg || {};
        var out = { normal: [], preAdhan: [] };
        if (cfg.enabled === false) return out;

        var chips = cfg.chips || {};
        var off = cfg.off || [];
        var soundId = cfg.sound || 'd:1';
        var seen = {};

        scheduledEvents().forEach(function (e) {
            if (!e || off.indexOf(e.key) !== -1) return;
            var name = NAMES[e.key] || e.key;
            var leads = chips[e.key] || [];

            leads.forEach(function (leadValue) {
                var lead = parseInt(leadValue, 10);
                if (!(lead > 0)) return;
                var at = e.at - lead * 60000;
                if (at <= Date.now() + 1500) return;
                var base = e.id + '|' + lead;
                var nk = 'n:' + base;
                var ak = 'a:' + base;
                if (seen[nk]) return;
                seen[nk] = seen[ak] = 1;

                out.normal.push({
                    id: nk,
                    type: 'normal',
                    at: at,
                    title: 'بقي على أذان ' + name,
                    body: minutesAr(lead) + ' — الأذان عند ' + e.time,
                    dedupeKey: nk
                });
                out.preAdhan.push({
                    id: ak,
                    type: 'pre_adhan',
                    at: at,
                    title: 'تنبيه قبل أذان ' + name,
                    body: 'تبقّى ' + minutesAr(lead) + ' على الأذان',
                    soundId: soundId,
                    dedupeKey: ak
                });
            });

            /* إشعار عادي عند دخول وقت الصلاة؛ الصوت في هذا التوقيت مسؤول عنه الأذان. */
            var nowBase = 'now:' + e.id;
            var nowKey = 'n:' + nowBase;
            if (!seen[nowKey] && e.at > Date.now() + 1500) {
                seen[nowKey] = 1;
                out.normal.push({
                    id: nowKey,
                    type: 'normal',
                    at: e.at,
                    title: 'حان الآن وقت أذان ' + name,
                    body: 'الأذان عند ' + e.time,
                    dedupeKey: nowKey
                });
            }
        });

        return out;
    }

    function syncReminders(cfg) {
        var nb = notifyNative();
        if (!nb || typeof nb.schedule !== 'function') return Promise.resolve(false);
        var payload = buildReminderEvents(cfg);
        return Promise.resolve(nb.schedule(payload)).then(function (res) {
            emit('salat:notify-sync', res || {});
            return res || false;
        }).catch(function () { return false; });
    }

    function refreshReminders() {
        var cfg = lsGet('salat_reminders', {}) || {};
        return syncReminders(cfg);
    }

    function cancelReminders() {
        var nb = notifyNative();
        if (!nb || typeof nb.cancel !== 'function') return Promise.resolve(false);
        try { return Promise.resolve(nb.cancel()); } catch (e) { return Promise.resolve(false); }
    }

    function importSound(id, name, blob) {
        var nb = notifyNative();
        if (!nb || typeof nb.importSound !== 'function') return Promise.resolve(false);
        if (!blob) return Promise.resolve(false);
        return new Promise(function (resolve) {
            try {
                var fr = new FileReader();
                fr.onload = function () { resolve(String(fr.result || '')); };
                fr.onerror = function () { resolve(''); };
                fr.readAsDataURL(blob);
            } catch (e) { resolve(''); }
        }).then(function (data) {
            if (!data) return false;
            return Promise.resolve(nb.importSound({ id: id, name: name || 'صوتي', base64: data }))
                .then(function (r) { return !!(r && r.ok); })
                .catch(function () { return false; });
        });
    }

    function removeSound(id) {
        var nb = notifyNative();
        if (!nb || typeof nb.removeSound !== 'function') return Promise.resolve(false);
        try {
            return Promise.resolve(nb.removeSound({ id: id })).then(function (r) { return !!(r && r.removed); });
        } catch (e) { return Promise.resolve(false); }
    }

    function reminderState() {
        var nb = notifyNative();
        if (!nb || typeof nb.state !== 'function') return Promise.resolve(null);
        try { return Promise.resolve(nb.state()); } catch (e) { return Promise.resolve(null); }
    }

    function requestReminderPermission() {
        var nb = notifyNative();
        if (!nb || typeof nb.requestPermission !== 'function') return Promise.resolve(null);
        try { return Promise.resolve(nb.requestPermission()); } catch (e) { return Promise.resolve(null); }
    }

    function wipeReminders() {
        var nb = notifyNative();
        if (!nb || typeof nb.wipe !== 'function') return cancelReminders();
        try { return Promise.resolve(nb.wipe()); } catch (e) { return Promise.resolve(false); }
    }

    /* ===== وضع الاختبار: أذان بعدdelay + تنبيهات متكررة قبله ===== */

    function buildTest(cfg) {
        cfg = cfg || {};
        var delay = parseInt(cfg.delaySec, 10);
        var before = parseInt(cfg.beforeSec, 10);
        var repeat = parseInt(cfg.repeatSec, 10);
        if (!(delay > 0)) delay = 60;
        if (!(before > 0)) before = 30;
        if (!(repeat > 0)) repeat = 10;
        delay = Math.min(3600, Math.max(10, delay));
        before = Math.min(Math.max(1, delay - 5), Math.max(1, before));
        repeat = Math.min(300, Math.max(2, repeat));

        var now = Date.now();
        var adhanAt = now + delay * 1000;
        var start = Math.max(now + 1000, adhanAt - before * 1000);
        var run = 'test:' + now.toString(36);
        var reminders = [];

        for (var t = start, i = 0; t < adhanAt - 500 && i < 20; t += repeat * 1000, i++) {
            var remain = Math.max(1, Math.round((adhanAt - t) / 1000));
            var rid = run + ':r' + (i + 1);
            reminders.push({
                id: rid,
                type: 'test_reminder',
                dedupeKey: rid,
                at: t,
                title: cfg.reminderTitle || 'تنبيه تجريبي',
                body: 'بقي ' + remain + ' ثانية على الأذان التجريبي'
            });
        }

        return {
            id: run + ':adhan',
            adhanAt: adhanAt,
            title: cfg.title || 'اختبار الأذان',
            src: cfg.src || getSrc(),
            city: cfg.city || '',
            tz: cfg.tz || '',
            date: cfg.date || '',
            time: cfg.time || 'تجريبي',
            delaySec: delay,
            beforeSec: before,
            repeatSec: repeat,
            reminders: reminders
        };
    }

    function scheduleTest(cfg) {
        var nb = notifyNative();
        if (!nb || typeof nb.scheduleTest !== 'function') return Promise.resolve(false);
        var payload = buildTest(cfg);
        try {
            return Promise.resolve(nb.scheduleTest(payload)).then(function (res) {
                emit('salat:test-sync', res || {});
                return res || false;
            }).catch(function () { return false; });
        } catch (e) { return Promise.resolve(false); }
    }

    function cancelTest() {
        var nb = notifyNative();
        if (!nb || typeof nb.cancelTest !== 'function') return Promise.resolve(false);
        try {
            return Promise.resolve(nb.cancelTest()).then(function (r) { return !!(r && r.cancelled); })
                .catch(function () { return false; });
        } catch (e) { return Promise.resolve(false); }
    }

    function testState() {
        var nb = notifyNative();
        if (!nb || typeof nb.testState !== 'function') return Promise.resolve(null);
        try { return Promise.resolve(nb.testState()); } catch (e) { return Promise.resolve(null); }
    }

    window.SalatNotifications = {
        hasNative: function () { return !!notifyNative(); },
        build: buildReminderEvents,
        sync: syncReminders,
        refresh: refreshReminders,
        cancel: cancelReminders,
        wipe: wipeReminders,
        state: reminderState,
        requestPermission: requestReminderPermission,
        importSound: importSound,
        removeSound: removeSound,
        buildTest: buildTest,
        scheduleTest: scheduleTest,
        cancelTest: cancelTest,
        testState: testState
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
    } else { boot(); }
})();
