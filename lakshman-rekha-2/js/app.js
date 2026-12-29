  (function () {
    'use strict';

    // =========================================================================
    // SUPABASE MULTI-DEVICE SYNC CONFIGURATION
    // =========================================================================
    const EVIDENCE_BUCKET = "evidence";

    let supabaseClient = null;
    let realtimeChannel = null;
    let isApplyingRemoteSync = false;
    let isCloudLive = false;

    try {
      if (window.supabase && typeof window.supabase.createClient === 'function') {
        supabaseClient = window.SG_CONFIG.url && window.SG_CONFIG.key ? window.supabase.createClient(window.SG_CONFIG.url, window.SG_CONFIG.key, { auth: { persistSession: false } }) : null;
      }
    } catch (e) {
      supabaseClient = null;
    }

    // =========================================================================
    // SAFE STORAGE & BROADCAST HELPERS (never throw on restricted mobile WebViews)
    // =========================================================================
    function safeGetItem(key) {
      try { return window.localStorage ? window.localStorage.getItem(key) : null; } catch (e) { return null; }
    }
    function safeSetItem(key, val) {
      try { if (window.localStorage) window.localStorage.setItem(key, val); } catch (e) {}
    }

    const STORAGE_KEY = 'shimoga_guard_state_v3';
    const CHANNEL_NAME = 'shimoga_guard_sync_v2';
    const RATE_LIMIT_KEY = 'shimoga_guard_login_rl_v1';
    const THEME_KEY = 'shimogaguard_theme';

    let bc = null;
    try {
      if (!window.SG_CONFIG.url && typeof BroadcastChannel !== 'undefined') bc = new BroadcastChannel(CHANNEL_NAME);
    } catch (e) { bc = null; }

    // Safe DOM helper
    const $ = (id) => document.getElementById(id);
    const on = (el, evt, fn, opts) => { if (el && typeof el.addEventListener === 'function') el.addEventListener(evt, fn, opts); };
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
    const inr = (n) => '₹' + Number(n || 0).toLocaleString('en-IN');
    const relTime = (ts) => {
      const diff = Math.max(0, Math.floor((Date.now() - ts) / 60000));
      if (diff < 1) return 'Just now';
      if (diff < 60) return diff + 'm ago';
      return Math.floor(diff / 60) + 'h ' + (diff % 60) + 'm ago';
    };

    function setCloudStatusPill(live) {
      isCloudLive = Boolean(live);
      const pill = $('cloud-sync-pill');
      const dot = $('cloud-sync-dot');
      const label = $('cloud-sync-label');
      if (!pill || !dot || !label) return;
      if (isCloudLive) {
        pill.className = 'inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded-full border border-[var(--success)] bg-[var(--content)] text-[var(--success)] shrink-0';
        dot.className = 'w-1.5 h-1.5 rounded-full bg-[var(--success)]';
        label.textContent = 'Cloud Live';
      } else {
        pill.className = 'inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded-full border border-[var(--warning)] bg-[var(--content)] text-[var(--warning)] shrink-0';
        dot.className = 'w-1.5 h-1.5 rounded-full bg-[var(--warning)]';
        label.textContent = 'Offline Demo';
      }
    }

    // Compress data URL & upload to Supabase Storage "evidence" bucket (fallback to data URL on failure)
    async function compressDataUrlToBlob(dataUrl, maxWidth = 1024, quality = 0.78) {
      return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => {
          const scale = Math.min(1, maxWidth / (img.width || maxWidth));
          const w = Math.max(1, Math.round((img.width || maxWidth) * scale));
          const h = Math.max(1, Math.round((img.height || maxWidth) * scale));
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, w, h);
          canvas.toBlob((blob) => {
            if (blob) resolve(blob);
            else reject(new Error('Blob compression failed'));
          }, 'image/jpeg', quality);
        };
        img.onerror = () => reject(new Error('Image decode failed'));
        img.src = dataUrl;
      });
    }

    async function uploadEvidencePhoto(dataUrl, pathPrefix) {
      if (!dataUrl || typeof dataUrl !== 'string') return dataUrl;
      if (/^https?:\/\//i.test(dataUrl)) return dataUrl; // already a public URL
      if (!supabaseClient || !supabaseClient.storage) return dataUrl;
      try {
        const blob = await compressDataUrlToBlob(dataUrl, 1024, 0.78);
        const safePrefix = String(pathPrefix || 'photo').replace(/[^a-zA-Z0-9_-]/g, '');
        const filePath = safePrefix + '/' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.jpg';
        const { error: uploadErr } = await supabaseClient.storage
          .from(EVIDENCE_BUCKET)
          .upload(filePath, blob, { contentType: 'image/jpeg', upsert: true });
        if (uploadErr) return dataUrl;
        const { data } = supabaseClient.storage.from(EVIDENCE_BUCKET).getPublicUrl(filePath);
        if (data && data.publicUrl) return data.publicUrl;
      } catch (e) {
        // Silent fallback to data URL when offline or bucket missing
      }
      return dataUrl;
    }

    // Cloud sync (Supabase). Access is enforced by supabase/schema.sql.
    const CLOUD = Boolean(supabaseClient);
    const clean = (v) => typeof v === 'string' ? v.replace(/</g,'‹').replace(/>/g,'›').replace(/"/g,'”').replace(/'/g,'’').replace(/&/g,'＆').replace(/[\\`]/g,'')
      : Array.isArray(v) ? v.map(clean) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k,x]) => [clean(k), clean(x)])) : v;
    document.addEventListener('input', (e) => {
      const t = e.target;
      if (t.matches('input[type=text],input[type=tel],input[type=email],textarea')) { const c = clean(t.value); if (c !== t.value) t.value = c; }
    }, true);

    async function save(table, row) {
      if (!CLOUD || !row || !currentOfficerId) return;
      const { error } = await supabaseClient.from(table).upsert({ id: row.id, payload: row });
      if (error) showToast('Cloud save failed: ' + error.message, 'error');
    }
    const upsertRecordRemote = (r) => save('sg_records', r);
    const upsertAlertRemote = (a) => save('sg_alerts', a);
    const upsertActivityRemote = (a) => save('sg_activity', a);

    async function pullSupabaseData() {
      if (!CLOUD) return;
      const names = ['sg_records','sg_alerts','sg_activity','sg_partners','sg_sightings'];
      const res = await Promise.all(names.map((n) => supabaseClient.from(n).select('id, payload')));
      const [rec, alt, act, par, sig] = res.map((r) => clean((r.data || []).map((x) => ({ ...x.payload, id: x.id }))));
      const newest = (k) => (x, y) => y[k] - x[k];
      state.records = rec.sort(newest('timestamp'));
      state.alerts = alt.sort(newest('timestamp'));
      state.activity = act.sort(newest('ts')).slice(0, 25);
      state.partners = DEFAULT_PARTNERS.map((p) => par.find((x) => x.id === p.id) || { ...p });
      state.alerts.forEach((a) => {
        a.sightings = sig.filter((x) => x.alertId === a.id).sort(newest('ts'));
        if (a.sightings.length && a.status === 'Active') a.status = 'Sighting Reported';
      });
      if (currentOfficerId) await loadOfficers();
      renderAll();
    }

    async function loadOfficers() {
      const { data } = await supabaseClient.from('sg_profiles').select('*').eq('active', true);
      const map = {};
      clean(data || []).forEach((p) => {
        const old = state.officers[p.officer_id] || {};
        map[p.officer_id] = { id: p.officer_id, uid: p.user_id, name: p.name, initials: makeInitials(p.name), rank: p.rank, postId: p.post_id, isHead: p.is_head,
          photo: old.photo || null, signature: old.signature || generateOfficerSignature(1, p.name + ' · ' + p.officer_id), sigHash: 'SIG-' + p.officer_id };
      });
      state.officers = map;
    }

    async function updateProfile(off, fields) {
      const { error } = await supabaseClient.from('sg_profiles').update(fields).eq('user_id', off.uid);
      if (error) showToast('Profile not saved: ' + error.message, 'error');
    }

    async function cloudLogin(id, password) {
      const { error } = await supabaseClient.auth.signInWithPassword({ email: id.toLowerCase() + '@shimogaguard.example', password });
      if (error) return showToast('Sign in failed: ' + error.message, 'error');
      await loadOfficers();
      if (!state.officers[id]) { await supabaseClient.auth.signOut(); return showToast('No active officer profile for ' + id, 'error'); }
      enterApp(id, false);
    }

    let pullTimer = null;
    function subscribeSupabaseRealtime() {
      if (!CLOUD) return;
      if (realtimeChannel) supabaseClient.removeChannel(realtimeChannel);
      realtimeChannel = supabaseClient.channel('sg-live')
        .on('postgres_changes', { event: '*', schema: 'public' }, () => { clearTimeout(pullTimer); pullTimer = setTimeout(pullSupabaseData, 400); })
        .subscribe((st) => setCloudStatusPill(st === 'SUBSCRIBED'));
    }

    const CHECK_POSTS = [
      { id: 'CP-01', name: 'Sagara Road Check Post', highway: 'NH-206 West', lat: 13.9482, lng: 75.5345, status: 'Active' },
      { id: 'CP-02', name: 'BH Road / Bhadravati Post', highway: 'NH-206 East', lat: 13.9148, lng: 75.6165, status: 'Active' },
      { id: 'CP-03', name: 'Tirthahalli / Gajanur Post', highway: 'NH-169 SW', lat: 13.8935, lng: 75.5248, status: 'Active' },
      { id: 'CP-04', name: 'Honnali Road Check Post', highway: 'SH-57 NE', lat: 13.9615, lng: 75.5972, status: 'Staffed' },
      { id: 'CP-05', name: 'Shikaripura / Nyamathi Post', highway: 'SH-50 North', lat: 13.9725, lng: 75.5582, status: 'Staffed' },
      { id: 'CP-06', name: 'Outer Bypass Ring Post', highway: 'Ring Rd East', lat: 13.9362, lng: 75.6068, status: 'Staffed' }
    ];

    const DEFAULT_PARTNERS = [
      { id: 'H-01', name: 'Demo Hotel H-01', category: 'Hotel', area: 'Durgi Gudi, City Center', phone: '00000-000H1', lat: 13.9318, lng: 75.5705 },
      { id: 'H-02', name: 'Demo Hotel H-02', category: 'Hotel', area: 'BH Road, Opp Bus Stand', phone: '00000-000H2', lat: 13.9278, lng: 75.5802 },
      { id: 'H-03', name: 'Demo Hotel H-03', category: 'Hotel', area: 'Sagara Road, Alkola', phone: '00000-000H3', lat: 13.9395, lng: 75.5508 },
      { id: 'H-04', name: 'Demo Hotel H-04', category: 'Hotel', area: 'Gopi Circle, Nehru Rd', phone: '00000-000H4', lat: 13.9292, lng: 75.5665 },
      { id: 'H-05', name: 'Demo Hotel H-05', category: 'Hotel', area: 'Honnali Road, Kote', phone: '00000-000H5', lat: 13.9465, lng: 75.5818 },
      { id: 'H-06', name: 'Demo Hotel H-06', category: 'Hotel', area: 'Tirthahalli Rd, Gopala', phone: '00000-000H6', lat: 13.9132, lng: 75.5515 },
      { id: 'M-01', name: 'Demo Mechanic M-01', category: 'Mechanic', area: 'Sagara Road, Vinobhanagar', phone: '00000-000M1', lat: 13.9442, lng: 75.5435 },
      { id: 'M-02', name: 'Demo Mechanic M-02', category: 'Mechanic', area: 'BH Road Industrial Area', phone: '00000-000M2', lat: 13.9195, lng: 75.5998 },
      { id: 'M-03', name: 'Demo Mechanic M-03', category: 'Mechanic', area: 'Shikaripura Rd, Gopala Gowda', phone: '00000-000M3', lat: 13.9565, lng: 75.5562 },
      { id: 'M-04', name: 'Demo Mechanic M-04', category: 'Mechanic', area: 'Outer Bypass Junction', phone: '00000-000M4', lat: 13.9285, lng: 75.6032 },
      { id: 'M-05', name: 'Demo Mechanic M-05', category: 'Mechanic', area: 'Tirthahalli Rd, Gajanur', phone: '00000-000M5', lat: 13.9025, lng: 75.5365 },
      { id: 'M-06', name: 'Demo Mechanic M-06', category: 'Mechanic', area: 'Honnali Main Road', phone: '00000-000M6', lat: 13.9578, lng: 75.5885 },
      { id: 'P-01', name: 'Demo Petrol Pump P-01', category: 'Petrol Pump', area: 'BH Road, Machenahalli', phone: '00000-000P1', lat: 13.9112, lng: 75.6225 },
      { id: 'P-02', name: 'Demo Petrol Pump P-02', category: 'Petrol Pump', area: 'Sagara Rd, Navule', phone: '00000-000P2', lat: 13.9518, lng: 75.5262 },
      { id: 'P-03', name: 'Demo Petrol Pump P-03', category: 'Petrol Pump', area: 'Gopi Circle Central', phone: '00000-000P3', lat: 13.9242, lng: 75.5688 },
      { id: 'P-04', name: 'Demo Petrol Pump P-04', category: 'Petrol Pump', area: 'Outer Bypass East', phone: '00000-000P4', lat: 13.9388, lng: 75.5955 },
      { id: 'P-05', name: 'Demo Petrol Pump P-05', category: 'Petrol Pump', area: 'SH-57, Kommanahal', phone: '00000-000P5', lat: 13.9675, lng: 75.6052 },
      { id: 'P-06', name: 'Demo Petrol Pump P-06', category: 'Petrol Pump', area: 'NH-169, Gajanur Cross', phone: '00000-000P6', lat: 13.9082, lng: 75.5442 }
    ];

    const CHECKS = ['Physical body check', 'Purpose of travelling', 'Valid ID proof', 'Vehicle documents (RC / FC / Insurance)', 'Anti-social elements check', 'Liquor or gift involvement check'];
    const CHECKLIST_TEMPLATES = { Car: CHECKS, Bike: CHECKS, Truck: CHECKS, Other: CHECKS };

    const TAB_LABELS = {
      map: 'Live Map',
      inspect: 'Inspect Vehicle',
      records: 'Checked List',
      report: 'Report Suspect',
      alerts: 'Suspect Alerts',
      partners: 'Shimoga Partners'
    };

    // =========================================================================
    // CANVAS GENERATORS (safe fallback for older mobile WebViews)
    // =========================================================================
    function drawRoundRect(ctx, x, y, w, h, r) {
      if (ctx.roundRect) {
        ctx.beginPath();
        ctx.roundRect(x, y, w, h, r);
        return;
      }
      ctx.beginPath();
      ctx.moveTo(x + r, y);
      ctx.lineTo(x + w - r, y);
      ctx.quadraticCurveTo(x + w, y, x + w, y + r);
      ctx.lineTo(x + w, y + h - r);
      ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
      ctx.lineTo(x + r, y + h);
      ctx.quadraticCurveTo(x, y + h, x, y + h - r);
      ctx.lineTo(x, y + r);
      ctx.quadraticCurveTo(x, y, x + r, y);
      ctx.closePath();
    }

    function generateOfficerSignature(seed, label) {
      const c = document.createElement('canvas');
      c.width = 420; c.height = 130;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, c.width, c.height);
      ctx.strokeStyle = '#d1d5db'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(28, 96); ctx.lineTo(392, 96); ctx.stroke();
      ctx.strokeStyle = seed === 1 ? '#0f3d7a' : '#1e3a5f';
      ctx.lineWidth = 3.2; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      ctx.beginPath();
      if (seed === 1) {
        ctx.moveTo(52, 82); ctx.bezierCurveTo(60, 22, 95, 22, 86, 62); ctx.bezierCurveTo(75, 52, 118, 52, 102, 86);
        ctx.bezierCurveTo(118, 60, 145, 55, 138, 82); ctx.bezierCurveTo(155, 62, 175, 86, 198, 52);
        ctx.bezierCurveTo(212, 24, 215, 88, 228, 72); ctx.bezierCurveTo(295, 42, 310, 74, 345, 64);
        ctx.moveTo(46, 90); ctx.quadraticCurveTo(185, 76, 355, 84);
      } else {
        ctx.moveTo(58, 78); ctx.bezierCurveTo(68, 28, 72, 24, 62, 84);
        ctx.moveTo(106, 32); ctx.quadraticCurveTo(72, 56, 62, 62); ctx.quadraticCurveTo(95, 70, 118, 82);
        ctx.bezierCurveTo(135, 52, 152, 54, 158, 78); ctx.bezierCurveTo(175, 56, 192, 88, 206, 56);
        ctx.bezierCurveTo(270, 44, 295, 78, 336, 56); ctx.moveTo(64, 91); ctx.bezierCurveTo(150, 96, 250, 78, 350, 87);
      }
      ctx.stroke();
      ctx.fillStyle = '#475569'; ctx.font = '600 11px monospace'; ctx.fillText(label, 30, 116);
      return c.toDataURL('image/png');
    }

    function generateCameraSnapshot(opts) {
      const c = document.createElement('canvas'); c.width = 640; c.height = 380;
      const ctx = c.getContext('2d');
      const sky = ctx.createLinearGradient(0, 0, 0, 190);
      sky.addColorStop(0, '#0f172a'); sky.addColorStop(1, '#1e293b');
      ctx.fillStyle = sky; ctx.fillRect(0, 0, 640, 200);
      const road = ctx.createLinearGradient(0, 175, 0, 380);
      road.addColorStop(0, '#1f2937'); road.addColorStop(1, '#0b1120');
      ctx.fillStyle = road; ctx.fillRect(0, 175, 640, 205);
      ctx.strokeStyle = 'rgba(255,255,255,0.28)'; ctx.lineWidth = 4; ctx.setLineDash([28, 22]);
      ctx.beginPath(); ctx.moveTo(220, 185); ctx.lineTo(120, 380); ctx.moveTo(430, 185); ctx.lineTo(540, 380); ctx.stroke(); ctx.setLineDash([]);
      const bodyColor = /black|dark/i.test(opts.model || '') ? '#1f2430' : /red/i.test(opts.model || '') ? '#991b1b' : '#e2e8f0';
      ctx.fillStyle = bodyColor; drawRoundRect(ctx, 192, 186, 256, 84, 16); ctx.fill();
      ctx.fillStyle = '#0f172a'; ctx.beginPath(); ctx.moveTo(238, 184); ctx.lineTo(260, 143); ctx.lineTo(380, 143); ctx.lineTo(402, 184); ctx.closePath(); ctx.fill();
      ctx.fillStyle = '#fef08a'; ctx.fillRect(206, 212, 42, 14); ctx.fillRect(392, 212, 42, 14);
      ctx.fillStyle = '#f8fafc'; ctx.strokeStyle = '#111827'; ctx.lineWidth = 2;
      ctx.fillRect(256, 246, 128, 24); ctx.strokeRect(256, 246, 128, 24);
      ctx.fillStyle = '#0f172a'; ctx.font = 'bold 13px monospace'; ctx.textAlign = 'center';
      ctx.fillText((opts.plate || 'KA-14-XXXX').toUpperCase(), 320, 262); ctx.textAlign = 'left';
      ctx.strokeStyle = '#ef4444'; ctx.lineWidth = 2.5; ctx.setLineDash([8, 4]); ctx.strokeRect(178, 88, 284, 218); ctx.setLineDash([]);
      ctx.fillStyle = '#ef4444'; ctx.fillRect(178, 66, 160, 22);
      ctx.fillStyle = '#ffffff'; ctx.font = 'bold 12px monospace'; ctx.fillText('SIMULATED IMAGE', 186, 81);
      ctx.fillStyle = 'rgba(15,23,42,0.84)'; ctx.fillRect(0, 0, 640, 34); ctx.fillRect(0, 346, 640, 34);
      ctx.fillStyle = '#f8fafc'; ctx.font = 'bold 12px monospace'; ctx.fillText('REC · CHECK POST CAM 01', 16, 21);
      ctx.textAlign = 'right'; ctx.fillText(opts.timestamp || new Date().toLocaleString('en-IN'), 624, 21); ctx.textAlign = 'left';
      ctx.fillStyle = '#cbd5e1'; ctx.fillText((opts.postName || 'Shivamogga') + ' · ' + String(opts.type || 'Car').toUpperCase(), 16, 367);
      return c.toDataURL('image/jpeg', 0.88);
    }

    function generatePlateSnapshot(opts) {
      const cleanPlate = (opts.plate || 'KA-14-AB-1234').toUpperCase();
      const c = document.createElement('canvas'); c.width = 560; c.height = 200;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#0f172a'; ctx.fillRect(0, 0, 560, 200);
      ctx.fillStyle = '#f8fafc'; ctx.strokeStyle = '#0f172a'; ctx.lineWidth = 4;
      drawRoundRect(ctx, 38, 42, 484, 108, 10); ctx.fill(); ctx.stroke();
      ctx.fillStyle = '#1d4ed8'; ctx.fillRect(44, 48, 48, 96);
      ctx.fillStyle = '#ffffff'; ctx.font = 'bold 14px sans-serif'; ctx.textAlign = 'center'; ctx.fillText('IND', 68, 124);
      ctx.fillStyle = '#0f172a'; ctx.font = 'bold 44px monospace'; ctx.fillText(cleanPlate.replace(/-/g, ' '), 308, 113);
      ctx.textAlign = 'left'; ctx.fillStyle = '#22c55e'; ctx.font = 'bold 12px monospace';
      ctx.fillText('SIMULATED PLATE IMAGE', 26, 22);
      ctx.fillStyle = '#94a3b8'; ctx.fillText(opts.postName || 'Shivamogga Check Post', 26, 185);
      return c.toDataURL('image/jpeg', 0.9);
    }

    function makeInitials(name) {
      return (name || 'OF').trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || 'OF';
    }

    function makeSeal(officerId, plate) {
      const code = String(officerId || '000').split('-').pop();
      const rand = Math.random().toString(16).slice(2, 6).toUpperCase();
      return 'VER-SMG-' + code + '-' + ((plate || 'X').replace(/[^A-Z0-9]/gi, '').slice(-2).toUpperCase() || '00') + rand;
    }

    function createInitialState() {
      const sig1 = generateOfficerSignature(1, 'SI RAJESH KUMAR · KA-SMG-101');
      const sig2 = generateOfficerSignature(2, 'ASI KAVITHA GOWDA · KA-SMG-102');
      const now = Date.now();
      const fmt = (ms) => new Date(ms).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
      const sampleAlertPhoto = generateCameraSnapshot({ plate: 'KA-14-MH-8842', type: 'Car', model: 'White SUV (Tinted Glass)', postName: 'Sagara Road Check Post', timestamp: fmt(now - 24 * 60000) });
      const sampleAlertPlatePhoto = generatePlateSnapshot({ plate: 'KA-14-MH-8842', postName: 'Sagara Road Check Post' });
      return {
        officers: {
          'KA-SMG-101': { id: 'KA-SMG-101', password: 'shimoga101', name: 'SI Rajesh Kumar', initials: 'RK', rank: 'Sub-Inspector', postId: 'CP-01', isHead: true, photo: null, signature: sig1, sigHash: 'SIG-RK-101' },
          'KA-SMG-102': { id: 'KA-SMG-102', password: 'shimoga102', name: 'ASI Kavitha Gowda', initials: 'KG', rank: 'Asst. Sub-Inspector', postId: 'CP-02', isHead: true, photo: null, signature: sig2, sigHash: 'SIG-KG-102' }
        },
        partners: DEFAULT_PARTNERS.map((p) => ({ ...p })),
        records: [
          { id: 'REC-1003', plate: 'KA-14-EQ-4510', type: 'Truck', driver: 'Manjunath Naik', phone: '+91 94482 11902', route: 'Ashok Leyland · Arecanut Cargo', postId: 'CP-02', postName: 'BH Road / Bhadravati Post', checklist: CHECKLIST_TEMPLATES.Truck.map((t) => ({ label: t, checked: true, checkedById: 'KA-SMG-102', checkedByName: 'ASI Kavitha Gowda' })), notes: 'E-way bill matched.', officerId: 'KA-SMG-102', officerName: 'ASI Kavitha Gowda', signature: sig2, platePhoto: generatePlateSnapshot({ plate: 'KA-14-EQ-4510', postName: 'BH Road / Bhadravati Post' }), seal: 'VER-SMG-102-8C41A9', timestamp: now - 35 * 60000 },
          { id: 'REC-1002', plate: 'KA-14-Z-7721', type: 'Car', driver: 'Deepak Pai', phone: '+91 98455 60412', route: 'Hyundai Creta · Sagara → Shivamogga', postId: 'CP-01', postName: 'Sagara Road Check Post', checklist: CHECKLIST_TEMPLATES.Car.map((t) => ({ label: t, checked: true, checkedById: 'KA-SMG-101', checkedByName: 'SI Rajesh Kumar' })), notes: 'All documents valid.', officerId: 'KA-SMG-101', officerName: 'SI Rajesh Kumar', signature: sig1, platePhoto: generatePlateSnapshot({ plate: 'KA-14-Z-7721', postName: 'Sagara Road Check Post' }), seal: 'VER-SMG-101-3F90D2', timestamp: now - 78 * 60000 }
        ],
        alerts: [
          { id: 'ALT-901', plate: 'KA-14-MH-8842', type: 'Car', model: 'White SUV (Tinted Glass)', reason: 'Check Post Evasion', priority: 'High', postId: 'CP-01', postName: 'Sagara Road Check Post', reward: 25000, notes: 'Accelerated past barricade heading toward Gopi Circle / BH Road. Report sighting to claim ₹25,000 cash prize.', photo: sampleAlertPhoto, platePhoto: sampleAlertPlatePhoto, reportedBy: 'KA-SMG-101', reportedByName: 'SI Rajesh Kumar', timestamp: now - 24 * 60000, status: 'Active', broadcastTo: DEFAULT_PARTNERS.map((p) => p.id), acknowledgedBy: ['H-03', 'P-02', 'M-01', 'P-01'], sightings: [] }
        ],
        activity: [
          { id: 'ACT-3', text: 'Auto-broadcast ALT-901 (KA-14-MH-8842) sent to 18 Shimoga partners', who: 'KA-SMG-101', ts: now - 24 * 60000, kind: 'alert' },
          { id: 'ACT-2', text: 'Approved Truck KA-14-EQ-4510 with signature VER-SMG-102-8C41A9', who: 'KA-SMG-102', ts: now - 35 * 60000, kind: 'approve' },
          { id: 'ACT-1', text: 'Approved Car KA-14-Z-7721 with signature VER-SMG-101-3F90D2', who: 'KA-SMG-101', ts: now - 78 * 60000, kind: 'approve' }
        ],
        version: Date.now()
      };
    }

    function loadState() {
      if (CLOUD) return { officers: {}, partners: DEFAULT_PARTNERS.map((p) => ({ ...p })), records: [], alerts: [], activity: [] };
      try {
        const raw = safeGetItem(STORAGE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && parsed.officers && Array.isArray(parsed.records) && Array.isArray(parsed.alerts)) {
            if (!Array.isArray(parsed.partners)) parsed.partners = DEFAULT_PARTNERS.map((p) => ({ ...p }));
            return parsed;
          }
        }
      } catch (e) {}
      return createInitialState();
    }

    let state = loadState();
    let currentOfficerId = null;
    let isPartnerGuestMode = false;
    let activeTab = 'map';
    let selectedMapEntity = { kind: 'post', id: 'CP-01' };
    let mapLayers = { posts: true, hotels: true, mechanics: true, pumps: true };
    let currentVType = 'Car';
    let currentChecklist = CHECKLIST_TEMPLATES.Car.map((label) => ({ label, checked: false, checkedById: null, checkedByName: null }));
    let inspPlatePhoto = null, inspPlateStream = null;
    let currentSuspectPhoto = null, repPlatePhoto = null, webcamStream = null;
    let partnerCategoryFilter = 'ALL';
    let recordsViewMode = 'cards';
    let pendingSightingAlertId = null;
    let editingPartnerId = null;
    let hasDrawnSig = false;
    let tempProfPhoto = null;
    let leafletMap = null, leafletLayerGroup = null;

    function persistState(note) {
      state.version = Date.now();
      if (!CLOUD) safeSetItem(STORAGE_KEY, JSON.stringify(state));
      if (bc && !isApplyingRemoteSync) {
        try { bc.postMessage({ type: 'STATE_SYNC', state, note: note || null }); } catch (e) {}
      }
    }
    if (bc) {
      bc.onmessage = (ev) => {
        if (ev && ev.data && ev.data.type === 'STATE_SYNC' && ev.data.state) {
          isApplyingRemoteSync = true;
          try {
            state = ev.data.state;
            renderAll();
          } finally {
            isApplyingRemoteSync = false;
          }
          if (ev.data.note) showToast(ev.data.note, 'info');
        }
      };
    }

    const getActiveOfficer = () => currentOfficerId ? state.officers[currentOfficerId] : null;
    const getPartners = () => state.partners || DEFAULT_PARTNERS;

    function showToast(message, type) {
      const c = $('toast-container');
      if (!c) return;
      const t = type || 'success';
      const border = { success: 'border-[var(--success)]', error: 'border-[var(--error)]', warning: 'border-[var(--warning)]', info: 'border-[var(--primary)]' }[t] || 'border-[var(--primary)]';
      const dot = { success: 'bg-[var(--success)]', error: 'bg-[var(--error)]', warning: 'bg-[var(--warning)]', info: 'bg-[var(--primary)]' }[t] || 'bg-[var(--primary)]';
      const el = document.createElement('div');
      el.className = 'pointer-events-auto flex items-center gap-2.5 px-3.5 py-2.5 rounded-xl bg-[var(--card)] border ' + border + ' shadow-lg text-xs text-[var(--foreground)] view-enter';
      el.innerHTML = '<span class="w-2 h-2 rounded-full shrink-0 ' + dot + '"></span><span class="font-medium">' + esc(message) + '</span>';
      c.appendChild(el);
      setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity 0.25s ease'; setTimeout(() => el.remove(), 260); }, 3400);
    }

    function logActivity(text, who, kind) {
      const act = { id: 'ACT-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5), text, who, ts: Date.now(), kind: kind || 'info' };
      state.activity.unshift(act);
      if (state.activity.length > 25) state.activity.pop();
      upsertActivityRemote(act);
    }

    function renderAvatarContent(el, officer) {
      if (!el || !officer) return;
      if (officer.photo) {
        el.innerHTML = '<img src="' + officer.photo + '" alt="' + esc(officer.name) + '" class="w-full h-full object-cover" />';
      } else {
        el.textContent = officer.initials || makeInitials(officer.name);
      }
    }

    // =========================================================================
    // DESKTOP HOVER TOOLTIP
    // =========================================================================
    const popupEl = $('smart-popup');
    on(document, 'pointermove', (e) => {
      if (!popupEl || e.pointerType !== 'mouse') return;
      const node = e.target && e.target.closest ? e.target.closest('[data-popup]') : null;
      const txt = node ? node.dataset.popup : '';
      if (!txt) { popupEl.classList.remove('visible'); return; }
      popupEl.textContent = txt;
      const left = Math.min(Math.max(8, e.clientX + 14), window.innerWidth - 236);
      const top = Math.min(Math.max(8, e.clientY + 14), window.innerHeight - 56);
      popupEl.style.left = left + 'px';
      popupEl.style.top = top + 'px';
      popupEl.classList.add('visible');
    }, { passive: true });
    on(document, 'pointerleave', () => { if (popupEl) popupEl.classList.remove('visible'); }, { passive: true });

    // =========================================================================
    // PERSISTENT LOGIN RATE LIMITING (3 ATTEMPTS / 60 SECONDS PER OFFICER ID)
    // =========================================================================
    const MAX_LOGIN_ATTEMPTS = 3;
    const RATE_LIMIT_WINDOW_MS = 60 * 1000;
    let lockoutTimer = null;

    function getRateLimitKey(rawId) {
      const clean = String(rawId || '').trim().toUpperCase();
      return clean || '__GLOBAL__';
    }
    function loadRateLimits() {
      try { return JSON.parse(safeGetItem(RATE_LIMIT_KEY)) || {}; } catch (e) { return {}; }
    }
    function saveRateLimits(map) {
      try { safeSetItem(RATE_LIMIT_KEY, JSON.stringify(map)); } catch (e) {}
    }
    function getPrunedAttempts(key) {
      const map = loadRateLimits();
      const now = Date.now();
      const list = (Array.isArray(map[key]) ? map[key] : []).filter((ts) => (now - ts) < RATE_LIMIT_WINDOW_MS);
      map[key] = list;
      saveRateLimits(map);
      return list;
    }
    function recordFailedAttempt(key) {
      const map = loadRateLimits();
      const now = Date.now();
      const list = (Array.isArray(map[key]) ? map[key] : []).filter((ts) => (now - ts) < RATE_LIMIT_WINDOW_MS);
      list.push(now);
      map[key] = list;
      saveRateLimits(map);
      return list;
    }
    function clearFailedAttempts(key) {
      const map = loadRateLimits();
      delete map[key];
      saveRateLimits(map);
    }
    function getLockoutRemainingSec(key) {
      const list = getPrunedAttempts(key);
      if (list.length < MAX_LOGIN_ATTEMPTS) return 0;
      const oldest = Math.min.apply(null, list);
      return Math.max(0, Math.ceil((RATE_LIMIT_WINDOW_MS - (Date.now() - oldest)) / 1000));
    }
    function updateLoginRateLimitUI(key) {
      const btn = $('login-submit-btn');
      const lbl = $('login-btn-label');
      const err = $('login-error');
      const hint = $('login-attempts-hint');
      if (!btn || !lbl || !err || !hint) return false;

      if (lockoutTimer) { clearInterval(lockoutTimer); lockoutTimer = null; }
      const remSec = getLockoutRemainingSec(key);

      if (remSec > 0) {
        btn.disabled = true;
        err.textContent = 'Too many failed attempts. Try again in ' + remSec + 's.';
        err.classList.remove('hidden');
        hint.textContent = 'Account temporarily locked for 1 minute.';
        hint.classList.remove('hidden');
        lbl.textContent = 'Locked (' + remSec + 's)';

        lockoutTimer = setInterval(() => {
          const left = getLockoutRemainingSec(key);
          if (left <= 0) {
            clearInterval(lockoutTimer);
            lockoutTimer = null;
            clearFailedAttempts(key);
            btn.disabled = false;
            err.classList.add('hidden');
            hint.classList.add('hidden');
            lbl.textContent = 'Sign In to Check Post Command';
            return;
          }
          err.textContent = 'Too many failed attempts. Try again in ' + left + 's.';
          lbl.textContent = 'Locked (' + left + 's)';
        }, 1000);
        return true;
      }

      btn.disabled = false;
      lbl.textContent = 'Sign In to Check Post Command';
      const used = getPrunedAttempts(key).length;
      if (used > 0) {
        const left = MAX_LOGIN_ATTEMPTS - used;
        hint.textContent = left + ' attempt' + (left === 1 ? '' : 's') + ' left before 1-minute lockout.';
        hint.classList.remove('hidden');
      } else {
        hint.classList.add('hidden');
      }
      return false;
    }

    // =========================================================================
    // LOGIN HANDLERS
    // =========================================================================
    document.querySelectorAll('[data-fill-officer]').forEach((btn) => {
      on(btn, 'click', () => {
        const off = state.officers[btn.dataset.fillOfficer];
        if (!off) return;
        $('login-id').value = off.id;
        $('login-password').value = off.password;
        $('login-error').classList.add('hidden');
        updateLoginRateLimitUI(getRateLimitKey(off.id));
      });
    });

    on($('login-id'), 'input', () => {
      updateLoginRateLimitUI(getRateLimitKey($('login-id').value));
    });

    on($('toggle-pw-btn'), 'click', () => {
      const inp = $('login-password');
      inp.type = inp.type === 'password' ? 'text' : 'password';
      $('toggle-pw-btn').textContent = inp.type === 'password' ? 'Show' : 'Hide';
    });

    let loginBusy = false;
    on($('login-form'), 'submit', (e) => {
      e.preventDefault();
      if (loginBusy) return;
      const id = $('login-id').value.trim().toUpperCase();
      const rlKey = getRateLimitKey(id);
      if (updateLoginRateLimitUI(rlKey)) return;

      if (CLOUD) return cloudLogin(id, $('login-password').value);
      const off = state.officers[id];
      const btn = $('login-submit-btn');
      const lbl = $('login-btn-label');

      if (!off || off.password !== $('login-password').value) {
        const attempts = recordFailedAttempt(rlKey);
        const attemptsLeft = Math.max(0, MAX_LOGIN_ATTEMPTS - attempts.length);
        if (attemptsLeft === 0) { updateLoginRateLimitUI(rlKey); return; }

        loginBusy = true;
        $('login-error').textContent = 'Wrong Officer ID or password.';
        $('login-error').classList.remove('hidden');
        $('login-attempts-hint').textContent = attemptsLeft + ' attempt' + (attemptsLeft === 1 ? '' : 's') + ' left before 1-minute lockout.';
        $('login-attempts-hint').classList.remove('hidden');
        btn.classList.remove('is-success');
        void btn.offsetWidth;
        btn.classList.add('is-error');
        lbl.textContent = '✕ Wrong ID or Password';
        setTimeout(() => {
          btn.classList.remove('is-error');
          if (!updateLoginRateLimitUI(rlKey)) lbl.textContent = 'Sign In to Check Post Command';
          loginBusy = false;
        }, 850);
        return;
      }

      clearFailedAttempts(rlKey);
      $('login-attempts-hint').classList.add('hidden');
      $('login-error').classList.add('hidden');
      loginBusy = true;
      btn.classList.remove('is-error');
      btn.classList.add('is-success');
      lbl.textContent = '✓ Access Granted';
      setTimeout(() => {
        btn.classList.remove('is-success');
        lbl.textContent = 'Sign In to Check Post Command';
        loginBusy = false;
        enterApp(id, false);
        showToast('Welcome, ' + off.name + ' (' + off.id + ')', 'success');
      }, 820);
    });

    on($('open-partner-guest-btn'), 'click', () => {
      enterApp(null, true);
      showToast('Public Partner Alert Portal opened', 'info');
    });

    on($('open-change-pw-login-btn'), 'click', () => {
      $('lpw-id').value = $('login-id').value.trim().toUpperCase();
      $('lpw-old').value = '';
      $('lpw-new').value = '';
      $('login-pw-modal').classList.remove('hidden');
    });

    on($('lpw-save-btn'), 'click', () => {
      if (CLOUD) return showToast('Sign in first, then use Edit Profile', 'info');
      const id = $('lpw-id').value.trim().toUpperCase();
      const oldPw = $('lpw-old').value;
      const newPw = $('lpw-new').value;
      const off = state.officers[id];
      if (!off || off.password !== oldPw) return showToast('Invalid Officer ID or current password', 'error');
      if (newPw.length < 4) return showToast('New password must be at least 4 characters', 'warning');
      off.password = newPw;
      persistState(off.name + ' changed password');
      $('login-pw-modal').classList.add('hidden');
      showToast('Password updated for ' + off.id, 'success');
    });

    // =========================================================================
    // APP ENTRY, MENU & NAVIGATION
    // =========================================================================
    function populatePostSelects() {
      const opts = CHECK_POSTS.map((cp) => '<option value="' + cp.id + '">' + esc(cp.id) + ' — ' + esc(cp.name) + '</option>').join('');
      if ($('insp-post')) $('insp-post').innerHTML = opts;
      if ($('rep-post')) $('rep-post').innerHTML = opts;
      if ($('new-off-post')) $('new-off-post').innerHTML = opts;
      const off = getActiveOfficer();
      if (off) {
        if ($('insp-post')) $('insp-post').value = off.postId;
        if ($('rep-post')) $('rep-post').value = off.postId;
      }
    }

    function updateOfficerHeader() {
      const off = getActiveOfficer();
      if (!off) return;
      const post = CHECK_POSTS.find((c) => c.id === off.postId) || CHECK_POSTS[0];
      renderAvatarContent($('officer-avatar'), off);
      $('officer-name-top').textContent = off.name;
      $('officer-id-top').textContent = off.id;
      $('officer-head-pill').classList.toggle('hidden', !off.isHead);
      document.querySelectorAll('.head-only').forEach((el) => el.classList.toggle('hidden', !off.isHead));
      $('header-post-label').textContent = post.id + ' · ' + post.name;
      $('sig-officer-code').textContent = off.id;
      $('inspect-post-pill').textContent = post.id + ' · ' + post.name;
      $('profile-sig-img').src = off.signature;
      $('profile-sig-hash').textContent = off.sigHash;
    }

    function enterApp(officerId, partnerGuest) {
      currentOfficerId = officerId;
      isPartnerGuestMode = Boolean(partnerGuest);
      $('login-screen').classList.add('hidden');
      $('app-shell').classList.remove('hidden');

      document.querySelectorAll('.officer-only').forEach((el) => el.classList.toggle('hidden', isPartnerGuestMode));
      if (isPartnerGuestMode) {
        $('officer-badge').classList.add('hidden');
        $('officer-badge').classList.remove('sm:flex');
        $('menu-logout-label').textContent = 'Officer Login';
        $('header-post-label').textContent = 'Public Partner Portal';
        setActiveTab('alerts');
      } else {
        $('officer-badge').classList.remove('hidden');
        $('officer-badge').classList.add('sm:flex');
        $('menu-logout-label').textContent = 'Switch Officer / Sign Out';
        updateOfficerHeader();
        populatePostSelects();
        setActiveTab('map');
        initSignaturePad();
      }
      renderAll();
      // Pull latest cloud rows right after login and ensure Realtime is active
      document.body.classList.toggle('guest', isPartnerGuestMode);
      pullSupabaseData();
      subscribeSupabaseRealtime();
    }

    function logoutToLogin() {
      closeMenuDropdown();
      stopWebcam();
      stopInspPlateWebcam();
      currentOfficerId = null;
      isPartnerGuestMode = false;
      $('app-shell').classList.add('hidden');
      $('login-screen').classList.remove('hidden');
      $('login-password').value = '';
      if (CLOUD) return location.reload();
      updateLoginRateLimitUI(getRateLimitKey($('login-id').value));
    }

    const menuPanel = $('menu-dropdown-panel');
    const menuBtn = $('menu-toggle-btn');
    function openMenuDropdown() { menuPanel.classList.remove('hidden'); menuBtn.setAttribute('aria-expanded', 'true'); }
    function closeMenuDropdown() { menuPanel.classList.add('hidden'); menuBtn.setAttribute('aria-expanded', 'false'); }

    on(menuBtn, 'click', (e) => {
      e.stopPropagation();
      if (menuPanel.classList.contains('hidden')) openMenuDropdown();
      else closeMenuDropdown();
    });
    on(document, 'click', (e) => {
      if (!e.target.closest || !e.target.closest('#menu-dropdown-wrap')) closeMenuDropdown();
    });
    on($('menu-logout-btn'), 'click', logoutToLogin);
    on($('menu-profile-btn'), 'click', () => { closeMenuDropdown(); openProfileModal(); });
    on($('officer-badge'), 'click', openProfileModal);
    on($('menu-manage-officers-btn'), 'click', () => { closeMenuDropdown(); openManageOfficersModal(); });

    function setActiveTab(tab) {
      if (isPartnerGuestMode && ['inspect', 'records', 'report'].indexOf(tab) !== -1) tab = 'alerts';
      activeTab = tab;
      closeMenuDropdown();
      $('current-tab-chip').textContent = TAB_LABELS[tab] || tab;
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('hidden', p.id !== 'tab-' + tab));
      document.querySelectorAll('.menu-item').forEach((btn) => {
        const active = btn.dataset.tab === tab;
        btn.classList.toggle('bg-[var(--primary)]', active);
        btn.classList.toggle('text-[var(--primary-foreground)]', active);
        btn.classList.toggle('text-[var(--foreground)]', !active);
      });
      document.querySelectorAll('[data-mob-tab]').forEach((btn) => {
        btn.classList.toggle('is-active', btn.dataset.mobTab === tab);
      });
      if (tab === 'inspect') requestAnimationFrame(() => resizeSignaturePad());
      if (tab === 'map') {
        initOrRefreshLeafletMap();
        setTimeout(() => { if (leafletMap) leafletMap.invalidateSize(); }, 200);
      }
      window.scrollTo({ top: 0, behavior: 'auto' });
    }

    document.querySelectorAll('.menu-item').forEach((btn) => on(btn, 'click', () => setActiveTab(btn.dataset.tab)));
    document.querySelectorAll('[data-mob-tab]').forEach((btn) => on(btn, 'click', () => setActiveTab(btn.dataset.mobTab)));
    on($('mob-menu-trigger'), 'click', (e) => {
      e.stopPropagation();
      window.scrollTo({ top: 0, behavior: 'smooth' });
      openMenuDropdown();
    });
    on($('alerts-new-btn'), 'click', () => setActiveTab('report'));

    // =========================================================================
    // PROFILE & HEAD OFFICER MANAGEMENT
    // =========================================================================
    function openProfileModal() {
      const off = getActiveOfficer(); if (!off) return;
      tempProfPhoto = off.photo || null;
      renderAvatarContent($('prof-avatar-preview'), { name: off.name, initials: off.initials, photo: tempProfPhoto });
      $('prof-name-input').value = off.name;
      $('prof-old-pw').value = ''; $('prof-new-pw').value = ''; $('prof-confirm-pw').value = '';
      $('profile-modal').classList.remove('hidden');
    }
    on($('prof-photo-file'), 'change', (e) => {
      const file = e.target.files && e.target.files[0]; if (!file) return;
      const r = new FileReader();
      r.onload = () => { tempProfPhoto = r.result; $('prof-avatar-preview').innerHTML = '<img src="' + tempProfPhoto + '" class="w-full h-full object-cover" />'; };
      r.readAsDataURL(file);
    });
    on($('prof-photo-remove-btn'), 'click', () => {
      tempProfPhoto = null;
      const off = getActiveOfficer();
      if (off) $('prof-avatar-preview').textContent = makeInitials($('prof-name-input').value || off.name);
    });
    on($('prof-save-btn'), 'click', () => {
      const off = getActiveOfficer(); if (!off) return;
      const newName = $('prof-name-input').value.trim();
      if (!newName) return showToast('Display name cannot be empty', 'warning');
      const oldPw = $('prof-old-pw').value, newPw = $('prof-new-pw').value, confirmPw = $('prof-confirm-pw').value;
      if (newPw || oldPw || confirmPw) {
        if (!CLOUD && oldPw !== off.password) return showToast('Current password is incorrect', 'error');
        if (newPw.length < 4) return showToast('New password must be at least 4 characters', 'warning');
        if (newPw !== confirmPw) return showToast('New passwords do not match', 'error');
        if (CLOUD) supabaseClient.auth.updateUser({ password: newPw }).then(({ error }) => error && showToast(error.message, 'error'));
        else off.password = newPw;
      }
      if (CLOUD) updateProfile(off, { name: newName });
      off.name = newName; off.initials = makeInitials(newName); off.photo = tempProfPhoto;
      updateOfficerHeader(); logActivity('Updated profile settings', off.id, 'info');
      persistState(off.name + ' updated profile'); $('profile-modal').classList.add('hidden');
      renderAll(); showToast('Profile saved!', 'success');
    });

    function openManageOfficersModal() {
      const me = getActiveOfficer();
      if (!me || !me.isHead) return showToast('Only a Head Officer can manage officers', 'error');
      populatePostSelects(); renderManageOfficersList();
      $('manage-officers-modal').classList.remove('hidden');
    }
    function renderManageOfficersList() {
      const me = getActiveOfficer();
      $('manage-officers-list').innerHTML = Object.values(state.officers).map((off) => {
        const cp = CHECK_POSTS.find((c) => c.id === off.postId) || CHECK_POSTS[0];
        const canRemove = off.id !== me.id && !off.isHead;
        return '<div class="flex flex-wrap items-center justify-between gap-2 p-3 rounded-xl bg-[var(--content)] border border-[var(--card-border)]">' +
          '<div class="flex items-center gap-2.5 min-w-0">' +
            '<div class="w-9 h-9 rounded-full bg-[var(--primary)] text-[var(--primary-foreground)] text-xs font-bold flex items-center justify-center overflow-hidden shrink-0">' +
              (off.photo ? '<img src="' + off.photo + '" class="w-full h-full object-cover" />' : esc(off.initials)) +
            '</div>' +
            '<div class="min-w-0">' +
              '<div class="flex items-center gap-1.5 flex-wrap"><span class="text-xs font-bold">' + esc(off.name) + '</span>' +
                (off.isHead ? '<span class="text-[10px] font-bold px-1.5 py-0.5 rounded bg-[var(--card)] border border-[var(--warning)] text-[var(--warning)]">HEAD</span>' : '<span class="text-[10px] px-1.5 py-0.5 rounded bg-[var(--card)] text-[var(--muted-foreground)]">STAFF</span>') +
              '</div>' +
              '<div class="text-[11px] font-mono text-[var(--muted-foreground)] truncate">' + esc(off.id) + ' · ' + esc(off.rank) + ' · ' + esc(cp.id) + '</div>' +
            '</div>' +
          '</div>' +
          (canRemove ? '<button type="button" onclick="window.__removeOfficer(\'' + esc(off.id) + '\')" class="tap-target px-2.5 py-1.5 rounded-lg bg-[var(--card)] border border-[var(--error)] text-xs font-semibold text-[var(--error)] cursor-pointer">Remove</button>' : '<span class="text-[11px] text-[var(--muted-foreground)]">' + (off.id === me.id ? 'You' : 'Head') + '</span>') +
        '</div>';
      }).join('');
    }
    on($('add-officer-submit-btn'), 'click', () => {
      const me = getActiveOfficer(); if (!me || !me.isHead) return;
      if (CLOUD) return showToast('Create accounts in the Supabase dashboard (see README)', 'info');
      const id = $('new-off-id').value.trim().toUpperCase();
      const name = $('new-off-name').value.trim();
      const rank = $('new-off-rank').value.trim() || 'Police Officer';
      const pw = $('new-off-pw').value;
      const postId = $('new-off-post').value;
      const isHead = $('new-off-role').value === 'head';
      if (!id || !name || pw.length < 4) return showToast('Enter ID, Name, and password (min 4 chars)', 'warning');
      if (state.officers[id]) return showToast('Officer ID ' + id + ' already exists', 'error');
      if (isHead) Object.values(state.officers).forEach((o) => { if (o.postId === postId && o.isHead) o.isHead = false; });
      const sig = generateOfficerSignature(Math.random() > 0.5 ? 1 : 2, name.toUpperCase() + ' · ' + id);
      state.officers[id] = { id, password: pw, name, initials: makeInitials(name), rank, postId, isHead, photo: null, signature: sig, sigHash: 'SIG-' + makeInitials(name) + '-' + id.slice(-3) };
      $('new-off-id').value = ''; $('new-off-name').value = ''; $('new-off-rank').value = ''; $('new-off-pw').value = '';
      logActivity('Added officer ' + name + ' (' + id + ')', me.id, 'info');
      persistState('Added officer ' + name); renderManageOfficersList(); renderAll();
      showToast('Officer ' + id + ' added!', 'success');
    });
    window.__removeOfficer = (targetId) => {
      const me = getActiveOfficer(); if (!me || !me.isHead) return;
      const t = state.officers[targetId];
      if (!t || t.id === me.id || t.isHead) return showToast('Cannot remove a Head Officer or yourself', 'error');
      if (CLOUD) updateProfile(t, { active: false });
      delete state.officers[targetId];
      logActivity('Removed officer ' + t.name, me.id, 'info');
      persistState('Removed ' + t.name); renderManageOfficersList(); renderAll();
    };

    // =========================================================================
    // MASTER RENDER
    // =========================================================================
    function renderAll() {
      const activeAlerts = state.alerts.filter((a) => a.status !== 'Captured');
      const prizePool = activeAlerts.reduce((s, a) => s + Number(a.reward || 0), 0);
      $('nav-records-count').textContent = state.records.length;
      $('nav-alerts-count').textContent = activeAlerts.length;
      $('menu-alert-dot').classList.toggle('hidden', activeAlerts.length === 0);
      if ($('mob-alerts-dot')) $('mob-alerts-dot').classList.toggle('hidden', activeAlerts.length === 0);
      $('kpi-cleared').textContent = state.records.length;
      $('kpi-officers-count').textContent = Object.keys(state.officers).length + ' Officers Live';
      $('kpi-alerts').textContent = activeAlerts.length;
      $('kpi-prize-pool').textContent = inr(prizePool) + ' pool';

      syncDynamicOfficerSelects();
      renderMap();
      renderActivityFeed();
      renderChecklist();
      renderRecords();
      renderAlerts();
      renderPartners();
      updateLayerButtonStyles();
      updateRewardChips();
    }

    function syncDynamicOfficerSelects() {
      const opts = '<option value="ALL">All Officers</option>' + Object.values(state.officers).map((o) => '<option value="' + esc(o.id) + '">' + esc(o.name) + ' (' + esc(o.id.slice(-3)) + ')</option>').join('');
      const prevRec = $('records-filter-officer').value || 'ALL';
      const prevAlt = $('alerts-filter-officer').value || 'ALL';
      $('records-filter-officer').innerHTML = opts;
      $('alerts-filter-officer').innerHTML = opts;
      $('records-filter-officer').value = state.officers[prevRec] ? prevRec : 'ALL';
      $('alerts-filter-officer').value = state.officers[prevAlt] ? prevAlt : 'ALL';
    }

    // =========================================================================
    // REAL INTERACTIVE SHIVAMOGGA LEAFLET MAP
    // =========================================================================
    function updateLayerButtonStyles() {
      document.querySelectorAll('.layer-btn').forEach((btn) => {
        const onState = mapLayers[btn.dataset.layer];
        btn.classList.toggle('bg-[var(--primary)]', onState);
        btn.classList.toggle('text-[var(--primary-foreground)]', onState);
        btn.classList.toggle('border-[var(--primary)]', onState);
        btn.classList.toggle('bg-[var(--content)]', !onState);
        btn.classList.toggle('text-[var(--muted-foreground)]', !onState);
        btn.classList.toggle('border-[var(--border)]', !onState);
      });
    }
    document.querySelectorAll('.layer-btn').forEach((btn) => {
      on(btn, 'click', () => {
        mapLayers[btn.dataset.layer] = !mapLayers[btn.dataset.layer];
        updateLayerButtonStyles();
        renderMap();
      });
    });

    function initOrRefreshLeafletMap() {
      if (typeof L === 'undefined') return;
      if (!leafletMap) {
        leafletMap = L.map('shimoga-leaflet-map', { zoomControl: true }).setView([13.9299, 75.5681], 12);
        L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { attribution: '&copy; OpenStreetMap', maxZoom: 19 }).addTo(leafletMap);
        leafletLayerGroup = L.layerGroup().addTo(leafletMap);
      }
    }
    on($('map-recenter-btn'), 'click', () => { if (leafletMap) leafletMap.setView([13.9299, 75.5681], 12, { animate: true }); });

    function renderMap() {
      renderMapDetailCard();
      if (typeof L === 'undefined') return;
      if (!leafletMap) initOrRefreshLeafletMap();
      if (!leafletLayerGroup) return;
      leafletLayerGroup.clearLayers();

      const activeAlerts = state.alerts.filter((a) => a.status !== 'Captured');
      const partners = getPartners();

      activeAlerts.forEach((alert) => {
        const cp = CHECK_POSTS.find((c) => c.id === alert.postId) || CHECK_POSTS[0];
        L.marker([cp.lat, cp.lng], {
          interactive: false,
          icon: L.divIcon({ className: '', html: '<div class="sg-pulse-ring"></div>', iconSize: [34, 34], iconAnchor: [17, 17] })
        }).addTo(leafletLayerGroup);
        partners.forEach((p) => {
          const show = (p.category === 'Hotel' && mapLayers.hotels) || (p.category === 'Mechanic' && mapLayers.mechanics) || (p.category === 'Petrol Pump' && mapLayers.pumps);
          if (show) L.polyline([[cp.lat, cp.lng], [p.lat, p.lng]], { color: '#ef4444', weight: 1.6, opacity: 0.45, dashArray: '6 7', className: 'leaflet-dispatch-line' }).addTo(leafletLayerGroup);
        });
      });

      partners.forEach((p) => {
        const show = (p.category === 'Hotel' && mapLayers.hotels) || (p.category === 'Mechanic' && mapLayers.mechanics) || (p.category === 'Petrol Pump' && mapLayers.pumps);
        if (!show) return;
        const color = p.category === 'Hotel' ? '#a855f7' : p.category === 'Mechanic' ? '#f59e0b' : '#06b6d4';
        const code = p.category === 'Hotel' ? 'H' : p.category === 'Mechanic' ? 'M' : 'P';
        const m = L.marker([p.lat, p.lng], { icon: L.divIcon({ className: '', html: '<div class="sg-marker-badge" style="width:24px;height:24px;border-radius:9999px;background:' + color + ';">' + code + '</div>', iconSize: [24, 24], iconAnchor: [12, 12] }) }).addTo(leafletLayerGroup);
        m.bindTooltip(p.name + ' (' + p.category + ')');
        m.on('click', () => { selectedMapEntity = { kind: 'partner', id: p.id }; renderMapDetailCard(); });
      });

      if (mapLayers.posts) {
        CHECK_POSTS.forEach((cp) => {
          const hasAlert = activeAlerts.some((a) => a.postId === cp.id);
          const color = hasAlert ? '#ef4444' : '#3b82f6';
          const m = L.marker([cp.lat, cp.lng], { icon: L.divIcon({ className: '', html: '<div class="sg-marker-badge" style="width:28px;height:28px;border-radius:8px;background:' + color + ';">' + cp.id.slice(-1) + '</div>', iconSize: [28, 28], iconAnchor: [14, 14] }) }).addTo(leafletLayerGroup);
          m.bindTooltip(cp.id + ': ' + cp.name);
          m.on('click', () => { selectedMapEntity = { kind: 'post', id: cp.id }; renderMapDetailCard(); });
        });
      }

      Object.values(state.officers).forEach((off, idx) => {
        const cp = CHECK_POSTS.find((c) => c.id === off.postId) || CHECK_POSTS[0];
        const lat = cp.lat + 0.0022;
        const lng = cp.lng + (idx % 2 === 0 ? 0.0028 : -0.0028);
        const inner = off.photo ? '<img src="' + off.photo + '" style="width:100%;height:100%;object-fit:cover;border-radius:9999px;" />' : esc(off.initials);
        const m = L.marker([lat, lng], { icon: L.divIcon({ className: '', html: '<div class="sg-marker-badge" style="width:26px;height:26px;border-radius:9999px;background:#10b981;overflow:hidden;">' + inner + '</div>', iconSize: [26, 26], iconAnchor: [13, 13] }) }).addTo(leafletLayerGroup);
        m.bindTooltip(off.name + (off.isHead ? ' (HEAD)' : '') + ' · ' + cp.id);
        m.on('click', () => { selectedMapEntity = { kind: 'officer', id: off.id }; renderMapDetailCard(); });
      });
    }

    function renderMapDetailCard() {
      const card = $('map-detail-card');
      if (!card) return;
      const { kind, id } = selectedMapEntity;
      const partners = getPartners();

      if (kind === 'partner') {
        const p = partners.find((x) => x.id === id) || partners[0];
        const activeAlerts = state.alerts.filter((a) => a.status !== 'Captured');
        const waLink = activeAlerts.length ? buildWhatsAppUrl(p.phone, activeAlerts[0]) : '#';
        card.innerHTML =
          '<div class="flex items-start justify-between gap-2"><div><span class="text-xs font-semibold text-[var(--primary)]">' + esc(p.category) + ' Partner</span><h3 class="text-sm font-bold mt-0.5">' + esc(p.name) + '</h3><p class="text-xs text-[var(--muted-foreground)]">' + esc(p.area) + '</p></div><button type="button" onclick="window.__editPartner(\'' + p.id + '\')" class="px-2 py-1 rounded-lg bg-[var(--content)] border border-[var(--border)] text-[11px] font-medium cursor-pointer">Edit</button></div>' +
          '<div class="space-y-1 text-xs"><div class="font-mono">📞 ' + esc(p.phone) + '</div></div>' +
          '<div class="grid grid-cols-2 gap-1.5 text-xs"><a href="tel:' + esc(p.phone.replace(/[^0-9+]/g, '')) + '" class="tap-target flex items-center justify-center rounded-xl bg-[var(--content)] border border-[var(--border)] font-semibold">Call</a>' +
          (activeAlerts.length ? '<a href="' + waLink + '" target="_blank" rel="noopener" class="tap-target flex items-center justify-center rounded-xl bg-[#16a34a] text-white font-semibold">WhatsApp</a>' : '<span class="tap-target flex items-center justify-center rounded-xl bg-[var(--content)] text-[var(--muted-foreground)]">No Alert</span>') +
          '</div>';
        return;
      }

      if (kind === 'officer') {
        const off = state.officers[id]; if (!off) return;
        const cp = CHECK_POSTS.find((c) => c.id === off.postId) || CHECK_POSTS[0];
        card.innerHTML = '<div class="flex items-start justify-between gap-2"><div><span class="text-xs font-semibold text-[var(--success)]">' + (off.isHead ? 'HEAD OFFICER · Live' : 'Officer · Live') + '</span><h3 class="text-sm font-bold mt-0.5">' + esc(off.name) + '</h3><p class="text-xs text-[var(--muted-foreground)]">' + esc(off.rank) + ' · ' + esc(off.id) + '</p></div><div class="w-10 h-10 rounded-full bg-[var(--success)] text-white font-bold text-xs flex items-center justify-center overflow-hidden">' + (off.photo ? '<img src="' + off.photo + '" class="w-full h-full object-cover" />' : esc(off.initials)) + '</div></div><div class="text-xs text-[var(--muted-foreground)]">Assigned Post: <strong class="text-[var(--foreground)]">' + esc(cp.id) + ' — ' + esc(cp.name) + '</strong></div>';
        return;
      }

      const cp = CHECK_POSTS.find((c) => c.id === id) || CHECK_POSTS[0];
      const clearedHere = state.records.filter((r) => r.postId === cp.id).length;
      const alertsHere = state.alerts.filter((a) => a.postId === cp.id && a.status !== 'Captured');
      const head = Object.values(state.officers).find((o) => o.postId === cp.id && o.isHead);
      card.innerHTML =
        '<div class="flex items-start justify-between gap-2"><div><span class="text-xs font-semibold ' + (alertsHere.length ? 'text-[var(--error)]' : 'text-[var(--primary)]') + '">' + (alertsHere.length ? '⚠ Active Suspect Alert' : 'Check Post · ' + esc(cp.status)) + '</span><h3 class="text-sm font-bold mt-0.5">' + esc(cp.name) + '</h3><p class="text-[11px] text-[var(--muted-foreground)] font-mono">' + esc(cp.highway) + '</p></div><span class="text-xs font-mono font-bold px-2 py-1 rounded-lg bg-[var(--content)]">' + esc(cp.id) + '</span></div>' +
        '<div class="grid grid-cols-2 gap-2 text-xs"><div class="p-2 rounded-lg bg-[var(--content)]"><div class="text-[var(--muted-foreground)]">Cleared</div><div class="font-bold font-mono mt-0.5">' + clearedHere + '</div></div><div class="p-2 rounded-lg bg-[var(--content)]"><div class="text-[var(--muted-foreground)]">Head Officer</div><div class="font-semibold truncate mt-0.5">' + (head ? esc(head.name) : 'Unassigned') + '</div></div></div>' +
        (!isPartnerGuestMode ? '<div class="flex gap-2"><button type="button" onclick="window.__assignMyPost(\'' + cp.id + '\')" class="tap-target flex-1 py-2 px-3 rounded-xl bg-[var(--primary)] text-[var(--primary-foreground)] text-xs font-semibold cursor-pointer">Move Here</button><button type="button" onclick="window.__inspectAtPost(\'' + cp.id + '\')" class="tap-target flex-1 py-2 px-3 rounded-xl bg-[var(--content)] border border-[var(--border)] text-xs font-semibold cursor-pointer">Inspect</button></div>' : '');
    }

    window.__assignMyPost = (postId) => {
      const off = getActiveOfficer(); if (!off) return;
      off.postId = postId;
      if (CLOUD) updateProfile(off, { post_id: postId });
      const cp = CHECK_POSTS.find((c) => c.id === postId);
      updateOfficerHeader(); $('insp-post').value = postId; $('rep-post').value = postId;
      logActivity('Moved to ' + cp.id + ' (' + cp.name + ')', off.id, 'info');
      persistState(off.name + ' moved to ' + cp.name); renderAll();
      if (leafletMap) leafletMap.setView([cp.lat, cp.lng], 13, { animate: true });
      showToast('Assigned to ' + cp.name, 'success');
    };
    window.__inspectAtPost = (postId) => { window.__assignMyPost(postId); setActiveTab('inspect'); };
    on($('simulate-patrol-btn'), 'click', () => {
      const off = getActiveOfficer(); if (!off) return;
      const idx = CHECK_POSTS.findIndex((c) => c.id === off.postId);
      const next = CHECK_POSTS[(idx + 1) % CHECK_POSTS.length];
      selectedMapEntity = { kind: 'post', id: next.id };
      window.__assignMyPost(next.id);
    });

    function renderActivityFeed() {
      $('live-activity-list').innerHTML = state.activity.slice(0, 8).map((a) => {
        const dot = a.kind === 'alert' ? 'bg-[var(--error)]' : a.kind === 'approve' ? 'bg-[var(--success)]' : 'bg-[var(--primary)]';
        return '<div class="flex items-start gap-2.5 text-xs"><span class="w-2 h-2 rounded-full mt-1.5 shrink-0 ' + dot + '"></span><div class="min-w-0 flex-1"><div class="leading-snug">' + esc(a.text) + '</div><div class="text-[var(--muted-foreground)] font-mono">' + esc(a.who) + ' · ' + relTime(a.ts) + '</div></div></div>';
      }).join('');
    }

    // =========================================================================
    // SHARE HELPERS
    // =========================================================================
    function buildAlertShareText(alert) {
      return '🚨 LAKSHMAN REKHA SUSPECT ALERT 🚨\nVehicle: ' + alert.plate + ' (' + alert.type + ')\nModel: ' + alert.model + '\nReason: ' + alert.reason + '\nLast Seen: ' + alert.postName + '\nCash Prize: ' + inr(alert.reward) + '\nNote: ' + alert.notes;
    }
    function buildWhatsAppUrl(phone, alert) {
      const digits = String(phone || '').replace(/[^0-9]/g, '');
      const num = digits.length === 10 ? '91' + digits : digits;
      return 'https://wa.me/' + num + '?text=' + encodeURIComponent(buildAlertShareText(alert));
    }
    window.__shareAlertNative = async (alertId) => {
      const a = state.alerts.find((x) => x.id === alertId); if (!a) return;
      const text = buildAlertShareText(a);
      if (navigator.share) { try { await navigator.share({ title: 'Suspect Alert: ' + a.plate, text }); return; } catch (e) {} }
      try {
        const ta = document.createElement('textarea'); ta.value = text;
        document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove();
        showToast('Alert details copied!', 'success');
      } catch (e) { showToast('Use WhatsApp to share', 'info'); }
    };
    window.__downloadAlertPhoto = (alertId) => {
      const a = state.alerts.find((x) => x.id === alertId); if (!a || !a.photo) return;
      const link = document.createElement('a'); link.href = a.photo; link.download = 'suspect-' + a.plate + '.jpg';
      document.body.appendChild(link); link.click(); link.remove();
      showToast('Downloaded photo for ' + a.plate, 'success');
    };

    // =========================================================================
    // INSPECTION & TOUCH SIGNATURE PAD
    // =========================================================================
    document.querySelectorAll('.vtype-btn').forEach((btn) => {
      on(btn, 'click', () => {
        currentVType = btn.dataset.vtype;
        currentChecklist = CHECKLIST_TEMPLATES[currentVType].map((label) => ({ label, checked: false, checkedById: null, checkedByName: null }));
        renderChecklist();
      });
    });

    function renderChecklist() {
      document.querySelectorAll('.vtype-btn').forEach((btn) => {
        const active = btn.dataset.vtype === currentVType;
        btn.classList.toggle('bg-[var(--primary)]', active); btn.classList.toggle('text-[var(--primary-foreground)]', active); btn.classList.toggle('border-[var(--primary)]', active);
        btn.classList.toggle('bg-[var(--content)]', !active); btn.classList.toggle('text-[var(--foreground)]', !active); btn.classList.toggle('border-[var(--card-border)]', !active);
      });
      const done = currentChecklist.filter((i) => i.checked).length;
      const total = currentChecklist.length;
      $('checklist-title').textContent = currentVType + ' check post inspection';
      $('checklist-progress-label').textContent = done + '/' + total;
      $('checklist-progress-bar').style.width = (total ? Math.round((done / total) * 100) : 0) + '%';
      $('checklist-items').innerHTML = currentChecklist.map((item, idx) =>
        '<label class="flex items-center justify-between gap-3 p-2.5 rounded-xl border transition cursor-pointer ' + (item.checked ? 'bg-[var(--content)] border-[var(--success)]' : 'bg-[var(--content)] border-[var(--card-border)]') + '">' +
          '<div class="flex items-start gap-2.5 min-w-0"><input type="checkbox" data-todo-idx="' + idx + '" ' + (item.checked ? 'checked' : '') + ' class="w-4 h-4 mt-0.5 accent-[var(--success)] shrink-0" /><span class="text-xs font-medium">' + esc(item.label) + '</span></div>' +
          '<span class="text-[11px] font-mono shrink-0 ' + (item.checked ? 'text-[var(--success)] font-bold' : 'text-[var(--muted-foreground)]') + '">' + (item.checked ? 'PASS' : 'PENDING') + '</span>' +
        '</label>'
      ).join('');
      $('checklist-items').querySelectorAll('[data-todo-idx]').forEach((cb) => {
        on(cb, 'change', () => {
          const item = currentChecklist[+cb.dataset.todoIdx];
          const off = getActiveOfficer();
          item.checked = cb.checked;
          item.checkedById = cb.checked && off ? off.id : null;
          item.checkedByName = cb.checked && off ? off.name : null;
          renderChecklist();
        });
      });
    }

    on($('check-all-btn'), 'click', () => {
      const allDone = currentChecklist.every((i) => i.checked);
      const off = getActiveOfficer();
      currentChecklist.forEach((i) => { i.checked = !allDone; i.checkedById = i.checked && off ? off.id : null; i.checkedByName = i.checked && off ? off.name : null; });
      renderChecklist();
    });

    let sigCanvas = null, sigCtx = null, sigDrawing = false, sigInitialized = false;
    function getInkColor() { const t = document.documentElement.getAttribute('data-theme'); return '#0f2d63'; }
    function resizeSignaturePad() {
      if (!sigCanvas) return;
      const r = sigCanvas.getBoundingClientRect(); if (!r.width) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (sigCanvas.width === Math.round(r.width * dpr)) return;
      hasDrawnSig = false; $('sig-placeholder').classList.remove('hidden');
      sigCanvas.width = r.width * dpr; sigCanvas.height = r.height * dpr;
      sigCtx = sigCanvas.getContext('2d'); sigCtx.scale(dpr, dpr);
      sigCtx.lineWidth = 2.6; sigCtx.lineCap = 'round'; sigCtx.lineJoin = 'round'; sigCtx.strokeStyle = getInkColor();
    }
    function initSignaturePad() {
      sigCanvas = $('signature-pad'); resizeSignaturePad();
      if (sigInitialized || !sigCanvas) return;
      sigInitialized = true;
      const getPt = (e) => { const r = sigCanvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
      on(sigCanvas, 'pointerdown', (e) => {
        sigDrawing = true;
        if (sigCanvas.setPointerCapture) sigCanvas.setPointerCapture(e.pointerId);
        const pt = getPt(e); sigCtx.strokeStyle = getInkColor(); sigCtx.beginPath(); sigCtx.moveTo(pt.x, pt.y);
        hasDrawnSig = true; $('sig-placeholder').classList.add('hidden');
      });
      on(sigCanvas, 'pointermove', (e) => { if (!sigDrawing) return; const pt = getPt(e); sigCtx.lineTo(pt.x, pt.y); sigCtx.stroke(); });
      const stop = () => { sigDrawing = false; };
      on(sigCanvas, 'pointerup', stop); on(sigCanvas, 'pointercancel', stop);
    }
    function clearSignaturePad() {
      if (!sigCanvas || !sigCtx) return;
      const r = sigCanvas.getBoundingClientRect();
      sigCtx.clearRect(0, 0, r.width, r.height); hasDrawnSig = false; $('sig-placeholder').classList.remove('hidden');
    }
    function exportSignatureDataURL() {
      const out = document.createElement('canvas'); out.width = 420; out.height = 130;
      const ctx = out.getContext('2d'); ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, out.width, out.height);
      if (sigCanvas) ctx.drawImage(sigCanvas, 20, 8, 380, 100);
      const off = getActiveOfficer();
      if (off) { ctx.fillStyle = '#475569'; ctx.font = '600 11px monospace'; ctx.fillText(off.name.toUpperCase() + ' · ' + off.id, 24, 118); }
      return out.toDataURL('image/png');
    }
    on($('sig-clear-btn'), 'click', clearSignaturePad);
    on($('sig-load-saved-btn'), 'click', () => {
      const off = getActiveOfficer(); if (!off) return;
      const img = new Image();
      img.onload = () => { clearSignaturePad(); const r = sigCanvas.getBoundingClientRect(); sigCtx.drawImage(img, 0, 0, r.width, r.height); hasDrawnSig = true; $('sig-placeholder').classList.add('hidden'); };
      img.src = off.signature;
    });
    on($('sig-save-profile-btn'), 'click', () => {
      const off = getActiveOfficer(); if (!off || !hasDrawnSig) return showToast('Draw a signature first', 'warning');
      off.signature = exportSignatureDataURL(); $('profile-sig-img').src = off.signature;
      persistState(off.name + ' updated signature'); showToast('Signature saved to profile', 'success');
    });

    // Plate gate
    function stopInspPlateWebcam() {
      if (inspPlateStream) { inspPlateStream.getTracks().forEach((t) => t.stop()); inspPlateStream = null; }
      $('insp-plate-video').classList.add('hidden'); $('insp-plate-snap-btn').classList.add('hidden');
    }
    function updatePlateGateUI() {
      const unlocked = Boolean(inspPlatePhoto);
      $('plate-gate-card').classList.toggle('border-[var(--warning)]', !unlocked);
      $('plate-gate-card').classList.toggle('border-[var(--success)]', unlocked);
      $('plate-gate-status').textContent = unlocked ? '✓ Plate captured — unlocked' : 'Number plate photo not captured';
      $('plate-gate-status').className = 'text-xs font-semibold ' + (unlocked ? 'text-[var(--success)]' : 'text-[var(--error)]');
      $('inspect-lock-banner').classList.toggle('hidden', unlocked);
      $('inspect-locked-body').classList.toggle('opacity-50', !unlocked);
      $('inspect-locked-body').classList.toggle('pointer-events-none', !unlocked);
      $('inspect-locked-body').classList.toggle('select-none', !unlocked);
      $('insp-plate-retake-btn').classList.toggle('hidden', !unlocked);
      if (unlocked) requestAnimationFrame(() => resizeSignaturePad());
    }
    function setInspPlatePhoto(dataUrl, plateHint) {
      inspPlatePhoto = dataUrl; stopInspPlateWebcam();
      $('insp-plate-preview').src = dataUrl; $('insp-plate-preview').classList.remove('hidden'); $('insp-plate-empty').classList.add('hidden');
      if (plateHint) { $('insp-plate-step1').value = plateHint.toUpperCase(); $('insp-plate').value = plateHint.toUpperCase(); }
      updatePlateGateUI();
    }
    function clearInspPlatePhoto() {
      stopInspPlateWebcam(); inspPlatePhoto = null;
      $('insp-plate-preview').classList.add('hidden'); $('insp-plate-empty').classList.remove('hidden'); $('insp-plate-file').value = '';
      updatePlateGateUI();
    }
    const normPlate = (p) => String(p || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const suspectFor = (p) => state.alerts.find((a) => a.status !== 'Captured' && normPlate(a.plate) === normPlate(p));
    function checkSuspect() {
      const hit = suspectFor($('insp-plate').value);
      $('suspect-match').textContent = hit ? '⚠ SUSPECT MATCH: ' + hit.plate + ' (' + hit.reason + '). Do not clear this vehicle.' : '';
    }
    ['insp-plate', 'insp-plate-step1'].forEach((id) => on($(id), 'input', () => setTimeout(checkSuspect)));
    on($('insp-plate-step1'), 'input', () => { $('insp-plate').value = $('insp-plate-step1').value.toUpperCase(); });
    on($('insp-plate'), 'input', () => { $('insp-plate-step1').value = $('insp-plate').value.toUpperCase(); });
    on($('insp-plate-retake-btn'), 'click', clearInspPlatePhoto);
    on($('insp-plate-file'), 'change', (e) => { const f = e.target.files && e.target.files[0]; if (!f) return; const r = new FileReader(); r.onload = () => setInspPlatePhoto(r.result); r.readAsDataURL(f); });
    on($('insp-plate-anpr-btn'), 'click', () => {
      const plate = $('insp-plate-step1').value.trim().toUpperCase() || 'KA-14-SK-7094';
      const cp = CHECK_POSTS.find((c) => c.id === $('insp-post').value) || CHECK_POSTS[0];
      setInspPlatePhoto(generatePlateSnapshot({ plate, postName: cp.name }), plate);
      showToast('Captured plate ' + plate, 'success');
    });
    on($('insp-plate-webcam-btn'), 'click', async () => {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return $('insp-plate-anpr-btn').click();
      try {
        inspPlateStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
        const v = $('insp-plate-video'); v.srcObject = inspPlateStream; v.classList.remove('hidden');
        $('insp-plate-preview').classList.add('hidden'); $('insp-plate-empty').classList.add('hidden'); $('insp-plate-snap-btn').classList.remove('hidden');
      } catch (e) { showToast('Camera denied — use Upload or Demo plate image', 'warning'); }
    });
    on($('insp-plate-snap-btn'), 'click', () => {
      const v = $('insp-plate-video'); const c = document.createElement('canvas'); c.width = v.videoWidth || 560; c.height = v.videoHeight || 200;
      c.getContext('2d').drawImage(v, 0, 0, c.width, c.height); setInspPlatePhoto(c.toDataURL('image/jpeg', 0.9));
    });
    on($('approve-vehicle-btn'), 'click', async () => {
      const off = getActiveOfficer(); if (!off || !inspPlatePhoto) return showToast('Capture plate photo first', 'error');
      const plate = $('insp-plate').value.trim().toUpperCase();
      const driver = $('insp-driver').value.trim();
      if (!plate || !driver) return showToast('Enter Vehicle Number and Driver Name', 'error');
      if (currentChecklist.some((i) => !i.checked)) return showToast('Complete all checklist items first', 'warning');
      if (suspectFor(plate)) return showToast('Active suspect alert for ' + plate, 'error');
      if (!hasDrawnSig) return showToast('Sign or click "Use Saved"', 'warning');
      const cp = CHECK_POSTS.find((c) => c.id === $('insp-post').value) || CHECK_POSTS[0];
      const recId = 'REC-' + (1000 + state.records.length + 1) + '-' + Math.random().toString(36).slice(2, 5).toUpperCase();
      const uploadedPlateUrl = await uploadEvidencePhoto(inspPlatePhoto, 'plates/' + recId);
      const rec = {
        id: recId, plate, type: currentVType, driver, phone: $('insp-phone').value.trim(),
        route: $('insp-route').value.trim() || cp.name, postId: cp.id, postName: cp.name,
        checklist: currentChecklist.map((i) => ({ ...i, checkedById: off.id, checkedByName: off.name })),
        notes: $('insp-notes').value.trim(), officerId: off.id, officerName: off.name,
        signature: exportSignatureDataURL(), platePhoto: uploadedPlateUrl, seal: makeSeal(off.id, plate), timestamp: Date.now()
      };
      state.records.unshift(rec);
      upsertRecordRemote(rec);
      logActivity('Approved ' + rec.type + ' ' + rec.plate, off.id, 'approve');
      persistState(off.name + ' approved ' + rec.plate);
      $('insp-plate-step1').value = ''; $('insp-plate').value = ''; $('insp-driver').value = ''; $('insp-phone').value = ''; $('insp-route').value = ''; $('insp-notes').value = '';
      currentChecklist = CHECKLIST_TEMPLATES[currentVType].map((label) => ({ label, checked: false, checkedById: null, checkedByName: null }));
      clearSignaturePad(); clearInspPlatePhoto(); renderAll(); window.__openPassModal(rec.id);
    });
    on($('flag-suspect-shortcut-btn'), 'click', () => {
      if (!inspPlatePhoto) return showToast('Capture plate photo first', 'error');
      $('rep-plate').value = $('insp-plate').value.trim().toUpperCase();
      $('rep-type').value = currentVType; $('rep-model').value = $('insp-route').value.trim();
      setRepPlatePhoto(inspPlatePhoto); setActiveTab('report');
    });

    // =========================================================================
    // RECORDS
    // =========================================================================
    document.querySelectorAll('.rec-view-btn').forEach((btn) => on(btn, 'click', () => { recordsViewMode = btn.dataset.recView; renderRecords(); }));
    window.__filterRecordsOfficer = (id) => { $('records-filter-officer').value = id; renderRecords(); };
    function renderRecords() {
      const q = ($('records-search').value || '').toLowerCase();
      const ft = $('records-filter-type').value;
      const fo = $('records-filter-officer').value;
      document.querySelectorAll('.rec-view-btn').forEach((btn) => {
        const active = btn.dataset.recView === recordsViewMode;
        btn.classList.toggle('bg-[var(--primary)]', active); btn.classList.toggle('text-[var(--primary-foreground)]', active);
      });
      $('records-officer-summary').innerHTML = '<button type="button" onclick="window.__filterRecordsOfficer(\'ALL\')" class="text-left p-2.5 rounded-xl border cursor-pointer ' + (fo === 'ALL' ? 'bg-[var(--content)] border-[var(--primary)]' : 'bg-[var(--content)] border-[var(--card-border)]') + '"><div class="text-xs text-[var(--muted-foreground)]">All Officers</div><div class="text-sm font-bold font-mono mt-0.5">' + state.records.length + ' Vehicles</div></button>' +
        Object.values(state.officers).map((o) => '<button type="button" onclick="window.__filterRecordsOfficer(\'' + esc(o.id) + '\')" class="text-left p-2.5 rounded-xl border cursor-pointer ' + (fo === o.id ? 'bg-[var(--content)] border-[var(--primary)]' : 'bg-[var(--content)] border-[var(--card-border)]') + '"><div class="text-xs truncate text-[var(--muted-foreground)]">' + esc(o.name) + '</div><div class="text-xs font-bold font-mono mt-0.5">' + state.records.filter((r) => r.officerId === o.id).length + ' Checked</div></button>').join('');
      const list = state.records.filter((r) => (ft === 'ALL' || r.type === ft) && (fo === 'ALL' || r.officerId === fo) && (!q || (r.plate + ' ' + r.driver + ' ' + r.officerName + ' ' + r.postName).toLowerCase().indexOf(q) !== -1));
      $('records-grid').classList.toggle('hidden', recordsViewMode === 'table');
      $('records-table-wrap').classList.toggle('hidden', recordsViewMode !== 'table');
      if (recordsViewMode === 'table') {
        $('records-table-body').innerHTML = list.map((r) => '<tr><td class="py-2.5 px-3 font-mono font-bold">' + esc(r.plate) + '</td><td class="py-2.5 px-3">' + esc(r.driver) + ' · ' + esc(r.postName) + '</td><td class="py-2.5 px-3">' + r.checklist.length + '/' + r.checklist.length + ' PASS</td><td class="py-2.5 px-3">' + esc(r.officerName) + '</td><td class="py-2.5 px-3"><img src="' + r.signature + '" class="h-8 bg-white rounded p-0.5" /></td><td class="py-2.5 px-3"><button type="button" onclick="window.__openPassModal(\'' + r.id + '\')" class="text-[var(--primary)] font-semibold cursor-pointer">Pass</button></td></tr>').join('');
        return;
      }
      $('records-grid').innerHTML = list.map((r) =>
        '<article class="bg-[var(--card)] border border-[var(--border)] rounded-2xl p-4 space-y-2.5">' +
          '<div class="flex justify-between items-start"><span class="font-mono font-bold text-sm">' + esc(r.plate) + '</span><span class="text-xs px-2 py-0.5 rounded bg-[var(--content)] border border-[var(--success)] text-[var(--success)] font-semibold">Approved</span></div>' +
          '<div class="text-xs text-[var(--muted-foreground)]">' + esc(r.driver) + ' · ' + esc(r.postName) + '</div>' +
          '<div class="text-xs bg-[var(--content)] border border-[var(--card-border)] px-2.5 py-1.5 rounded-lg">Checked by <strong>' + esc(r.officerName) + '</strong></div>' +
          '<div class="bg-white rounded-xl p-1.5 flex justify-center"><img src="' + r.signature + '" class="max-h-12 object-contain" /></div>' +
          '<div class="flex justify-between text-xs pt-1 border-t border-[var(--card-border)]"><span class="text-[var(--muted-foreground)]">' + relTime(r.timestamp) + '</span><button type="button" onclick="window.__openPassModal(\'' + r.id + '\')" class="font-semibold text-[var(--primary)] cursor-pointer">Clearance Pass →</button></div>' +
        '</article>'
      ).join('');
    }
    ['records-search', 'records-filter-type', 'records-filter-officer'].forEach((id) => on($(id), 'input', renderRecords));

    window.__openPassModal = (recId) => {
      const r = state.records.find((x) => x.id === recId); if (!r) return;
      $('print-pass-area').innerHTML =
        '<div class="flex justify-between border-b border-[var(--border)] pb-3"><div><div class="text-xs font-bold uppercase text-[var(--primary)]">Shivamogga Police</div><h3 class="text-lg font-bold">Vehicle Clearance Pass</h3></div><span class="font-mono text-xs px-2 py-1 rounded bg-[var(--content)] border border-[var(--success)] text-[var(--success)] font-bold">CLEARED</span></div>' +
        (r.platePhoto ? '<img src="' + r.platePhoto + '" class="w-full h-24 object-cover rounded-xl border border-[var(--border)]" />' : '') +
        '<div class="grid grid-cols-2 gap-2 text-xs"><div><span class="text-[var(--muted-foreground)]">Plate:</span> <strong class="font-mono">' + esc(r.plate) + '</strong></div><div><span class="text-[var(--muted-foreground)]">Driver:</span> <strong>' + esc(r.driver) + '</strong></div><div><span class="text-[var(--muted-foreground)]">Post:</span> <strong>' + esc(r.postName) + '</strong></div><div><span class="text-[var(--muted-foreground)]">Seal:</span> <strong class="font-mono text-[var(--primary)]">' + esc(r.seal) + '</strong></div></div>' +
        '<div class="flex justify-between items-end pt-3 border-t border-[var(--border)] text-xs"><div><strong>' + esc(r.officerName) + '</strong><div class="font-mono text-[var(--muted-foreground)]">' + esc(r.officerId) + '</div></div><img src="' + r.signature + '" class="h-12 bg-white rounded border p-1" /></div>';
      $('pass-modal').classList.remove('hidden');
    };

    // =========================================================================
    // SUSPECT REPORT & BROADCAST
    // =========================================================================
    function updateRewardChips() {
      const val = Number($('rep-reward').value || 0);
      $('rep-reward-display').textContent = inr(val);
      document.querySelectorAll('.reward-chip').forEach((btn) => {
        const active = Number(btn.dataset.reward) === val;
        btn.classList.toggle('bg-[var(--warning)]', active); btn.classList.toggle('text-black', active);
        btn.classList.toggle('border-[var(--warning)]', active); btn.classList.toggle('bg-[var(--background)]', !active);
      });
    }
    document.querySelectorAll('.reward-chip').forEach((btn) => on(btn, 'click', () => { $('rep-reward').value = btn.dataset.reward; updateRewardChips(); }));
    on($('rep-reward'), 'input', updateRewardChips);

    function setRepPlatePhoto(d) { repPlatePhoto = d; $('rep-plate-photo-preview').src = d; $('rep-plate-photo-preview').classList.remove('hidden'); $('rep-plate-photo-empty').classList.add('hidden'); $('rep-plate-photo-badge').textContent = '✓ Attached'; $('rep-plate-photo-badge').className = 'text-xs font-semibold text-[var(--success)]'; }
    function setSuspectPhoto(d) { currentSuspectPhoto = d; stopWebcam(); $('rep-photo-preview').src = d; $('rep-photo-preview').classList.remove('hidden'); $('rep-photo-empty').classList.add('hidden'); }
    function stopWebcam() { if (webcamStream) { webcamStream.getTracks().forEach((t) => t.stop()); webcamStream = null; } $('rep-webcam-video').classList.add('hidden'); $('rep-snap-webcam-btn').classList.add('hidden'); }

    on($('rep-plate-photo-file'), 'change', (e) => { const f = e.target.files && e.target.files[0]; if (!f) return; const r = new FileReader(); r.onload = () => setRepPlatePhoto(r.result); r.readAsDataURL(f); });
    on($('rep-photo-file'), 'change', (e) => { const f = e.target.files && e.target.files[0]; if (!f) return; const r = new FileReader(); r.onload = () => setSuspectPhoto(r.result); r.readAsDataURL(f); });
    on($('rep-gen-plate-btn'), 'click', () => { const plate = $('rep-plate').value.trim().toUpperCase() || 'KA-14-SK-4049'; $('rep-plate').value = plate; setRepPlatePhoto(generatePlateSnapshot({ plate, postName: $('rep-post').value })); });
    on($('rep-gen-cam-btn'), 'click', () => {
      const plate = $('rep-plate').value.trim().toUpperCase() || 'KA-14-SK-4049';
      const model = $('rep-model').value.trim() || 'Dark SUV';
      $('rep-plate').value = plate; $('rep-model').value = model;
      setSuspectPhoto(generateCameraSnapshot({ plate, type: $('rep-type').value, model, postName: $('rep-post').value }));
      if (!repPlatePhoto) setRepPlatePhoto(generatePlateSnapshot({ plate, postName: $('rep-post').value }));
    });
    on($('rep-open-webcam-btn'), 'click', async () => {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return $('rep-gen-cam-btn').click();
      try {
        webcamStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
        const v = $('rep-webcam-video'); v.srcObject = webcamStream; v.classList.remove('hidden');
        $('rep-photo-preview').classList.add('hidden'); $('rep-photo-empty').classList.add('hidden'); $('rep-snap-webcam-btn').classList.remove('hidden');
      } catch (e) { showToast('Camera unavailable', 'warning'); }
    });
    on($('rep-snap-webcam-btn'), 'click', () => {
      const v = $('rep-webcam-video'); const c = document.createElement('canvas'); c.width = 640; c.height = 380;
      c.getContext('2d').drawImage(v, 0, 0, 640, 380); setSuspectPhoto(c.toDataURL('image/jpeg', 0.86));
    });
    on($('submit-suspect-btn'), 'click', async () => {
      const off = getActiveOfficer(); if (!off) return;
      const plate = $('rep-plate').value.trim().toUpperCase();
      const model = $('rep-model').value.trim();
      const reward = Number($('rep-reward').value || 10000);
      if (!plate || !model || !repPlatePhoto || !currentSuspectPhoto) return showToast('Enter plate, model, plate photo & vehicle photo', 'error');
      const cp = CHECK_POSTS.find((c) => c.id === $('rep-post').value) || CHECK_POSTS[0];
      const alertId = 'ALT-' + (900 + state.alerts.length + 1) + '-' + Math.random().toString(36).slice(2, 5).toUpperCase();
      const [uploadedVehicleUrl, uploadedPlateUrl] = await Promise.all([
        uploadEvidencePhoto(currentSuspectPhoto, 'vehicles/' + alertId),
        uploadEvidencePhoto(repPlatePhoto, 'plates/' + alertId)
      ]);
      const alertObj = {
        id: alertId, plate, type: $('rep-type').value, model, reason: $('rep-reason').value, priority: $('rep-priority').value,
        postId: cp.id, postName: cp.name, reward, notes: $('rep-notes').value.trim() || ('Spotted at ' + cp.name + '. Report immediately.'),
        photo: uploadedVehicleUrl, platePhoto: uploadedPlateUrl, reportedBy: off.id, reportedByName: off.name, timestamp: Date.now(), status: 'Active',
        broadcastTo: getPartners().map((p) => p.id), acknowledgedBy: [], sightings: []
      };
      state.alerts.unshift(alertObj);
      upsertAlertRemote(alertObj);
      logActivity('SUSPECT ALERT ' + alertObj.id + ' (' + plate + ') broadcast to 18 partners', off.id, 'alert');
      persistState('URGENT ALERT: ' + plate); renderAll();
      $('broadcast-modal').classList.remove('hidden');
      $('bc-modal-sub').textContent = 'Sharing ' + plate + ' (' + inr(reward) + ' prize) to 18 Shimoga partners...';
      $('bc-packet-preview').innerHTML = '<img src="' + alertObj.photo + '" class="w-full h-20 object-cover rounded-lg" /><img src="' + alertObj.platePhoto + '" class="w-full h-20 object-cover rounded-lg" />';
      $('bc-progress-bar').style.width = '0%';
      const feed = $('bc-partner-feed'); feed.innerHTML = '';
      getPartners().forEach((p, idx) => {
        setTimeout(() => {
          $('bc-progress-bar').style.width = Math.round(((idx + 1) / getPartners().length) * 100) + '%';
          const row = document.createElement('div');
          row.className = 'flex justify-between px-2.5 py-1.5 rounded-lg bg-[var(--content)] text-xs';
          row.innerHTML = '<span class="truncate"><strong>' + esc(p.name) + '</strong></span><span class="text-[var(--success)] font-mono font-semibold">Simulated</span>';
          feed.prepend(row);
        }, 60 * idx);
      });
    });
    on($('bc-view-map-btn'), 'click', () => { $('broadcast-modal').classList.add('hidden'); setActiveTab('map'); });
    on($('bc-done-btn'), 'click', () => { $('broadcast-modal').classList.add('hidden'); setActiveTab('alerts'); });

    // =========================================================================
    // ALERTS & PARTNERS
    // =========================================================================
    window.__filterAlertsOfficer = (id) => { $('alerts-filter-officer').value = id; renderAlerts(); };
    function renderAlerts() {
      const fStatus = $('alerts-filter-status').value;
      const fOfficer = $('alerts-filter-officer').value;
      $('alerts-officer-summary').innerHTML = '<button type="button" onclick="window.__filterAlertsOfficer(\'ALL\')" class="text-left p-2.5 rounded-xl border cursor-pointer ' + (fOfficer === 'ALL' ? 'bg-[var(--content)] border-[var(--error)]' : 'bg-[var(--content)] border-[var(--card-border)]') + '"><div class="text-xs text-[var(--muted-foreground)]">All Suspects</div><div class="text-sm font-bold font-mono mt-0.5">' + state.alerts.length + ' Total</div></button>' +
        Object.values(state.officers).map((o) => '<button type="button" onclick="window.__filterAlertsOfficer(\'' + esc(o.id) + '\')" class="text-left p-2.5 rounded-xl border cursor-pointer ' + (fOfficer === o.id ? 'bg-[var(--content)] border-[var(--error)]' : 'bg-[var(--content)] border-[var(--card-border)]') + '"><div class="text-xs truncate text-[var(--muted-foreground)]">' + esc(o.name) + '</div><div class="text-xs font-bold font-mono mt-0.5">' + state.alerts.filter((a) => a.reportedBy === o.id).length + ' Reported</div></button>').join('');
      const list = state.alerts.filter((a) => (fStatus === 'ALL' || a.status === fStatus) && (fOfficer === 'ALL' || a.reportedBy === fOfficer));
      $('alerts-list').innerHTML = list.map((a) =>
        '<article class="bg-[var(--card)] border border-[var(--border)] rounded-2xl overflow-hidden flex flex-col">' +
          '<div class="relative cursor-pointer" onclick="window.__openLightbox(\'Suspect — ' + esc(a.plate) + '\', this.querySelector(\'img\').src)">' +
            '<img src="' + a.photo + '" alt="' + esc(a.plate) + '" class="w-full h-44 object-cover" />' +
            '<div class="absolute top-2.5 left-2.5 flex gap-1.5"><span class="px-2 py-1 rounded bg-black/80 text-white font-mono text-xs font-bold">' + esc(a.plate) + '</span><span class="px-2 py-1 rounded bg-[var(--warning)] text-black font-mono text-xs font-bold">' + inr(a.reward) + '</span></div>' +
          '</div>' +
          '<div class="p-4 flex-1 flex flex-col gap-3">' +
            '<div><h3 class="text-sm font-bold">' + esc(a.model) + ' · <span class="text-[var(--error)]">' + esc(a.reason) + '</span></h3><div class="text-xs text-[var(--muted-foreground)] mt-0.5">Last seen: <strong>' + esc(a.postName) + '</strong> · By ' + esc(a.reportedByName) + '</div></div>' +
            '<p class="text-xs bg-[var(--content)] rounded-xl p-2.5">' + esc(a.notes) + '</p>' +
            '<div class="grid grid-cols-3 gap-1.5 text-xs">' +
              '<a href="' + buildWhatsAppUrl('', a) + '" target="_blank" rel="noopener" class="tap-target flex items-center justify-center rounded-xl bg-[#16a34a] text-white font-semibold">WhatsApp</a>' +
              '<button type="button" onclick="window.__shareAlertNative(\'' + a.id + '\')" class="tap-target rounded-xl bg-[var(--content)] border border-[var(--border)] font-semibold cursor-pointer">Share</button>' +
              '<button type="button" onclick="window.__downloadAlertPhoto(\'' + a.id + '\')" class="tap-target rounded-xl bg-[var(--content)] border border-[var(--border)] font-semibold cursor-pointer">Photo ↓</button>' +
            '</div>' +
            (!isPartnerGuestMode ? (a.sightings || []).map((x) => '<div class="text-xs rounded-lg border border-[var(--card-border)] p-2"><strong>' + esc(x.partnerName) + '</strong> · ' + esc(x.phone) + '<br>' + esc(x.note) + '</div>').join('') : '') +
            (a.status === 'Captured' ? '<div class="mt-auto text-xs font-bold text-[var(--success)]">✓ Captured and reward awarded</div>' :
            (!isPartnerGuestMode ? '<button type="button" onclick="window.__capture(\'' + a.id + '\')" class="tap-target rounded-xl border border-[var(--success)] text-[var(--success)] text-xs font-bold cursor-pointer">Mark captured and award</button>' : '') +
            '<button type="button" onclick="window.__openSighting(\'' + a.id + '\', \'\')" class="tap-target mt-auto rounded-xl bg-[var(--warning)] text-black text-xs font-bold cursor-pointer">Report Sighting / Claim Prize</button>') +
          '</div>' +
        '</article>'
      ).join('');
    }
    on($('alerts-filter-status'), 'change', renderAlerts);
    on($('alerts-filter-officer'), 'change', renderAlerts);

    window.__capture = (id) => {
      const off = getActiveOfficer(); const a = state.alerts.find((x) => x.id === id); if (!off || !a) return;
      a.status = 'Captured';
      upsertAlertRemote(a);
      logActivity('Captured ' + a.plate + ', reward ' + inr(a.reward) + ' marked awarded', off.id, 'approve');
      persistState(a.plate + ' captured'); renderAll();
    };
    window.__openSighting = (alertId, pid) => {
      pendingSightingAlertId = alertId;
      const a = state.alerts.find((x) => x.id === alertId); if (!a) return;
      $('sighting-modal-sub').textContent = a.plate + ' — ' + inr(a.reward) + ' Cash Prize';
      $('sight-partner').innerHTML = getPartners().map((p) => '<option value="' + p.id + '">' + esc(p.name) + ' (' + esc(p.category) + ')</option>').join('');
      if (pid) $('sight-partner').value = pid;
      $('sighting-modal').classList.remove('hidden');
    };
    on($('submit-sighting-btn'), 'click', () => {
      const a = state.alerts.find((x) => x.id === pendingSightingAlertId); if (!a) return;
      const p = getPartners().find((x) => x.id === $('sight-partner').value) || getPartners()[0];
      if (!$('sight-phone').value.trim() || !$('sight-note').value.trim()) return showToast('Enter phone & sighting note', 'error');
      const sighting = clean({ id: 'SGT-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7), alertId: a.id, partnerName: p.name, phone: $('sight-phone').value.trim(), note: $('sight-note').value.trim(), ts: Date.now() });
      a.sightings = [sighting, ...(a.sightings || [])];
      a.status = 'Sighting Reported';
      if (CLOUD) supabaseClient.from('sg_sightings').insert({ id: sighting.id, payload: sighting }).then(({ error }) => error && showToast('Sighting not sent: ' + error.message, 'error'));
      logActivity('Sighting reported for ' + a.plate + ' by ' + p.name, p.id, 'alert');
      persistState('Sighting reported by ' + p.name); $('sighting-modal').classList.add('hidden');
      renderAll(); showToast('Sighting registered for ' + p.name, 'success');
    });

    document.querySelectorAll('.pcat-btn').forEach((btn) => on(btn, 'click', () => { partnerCategoryFilter = btn.dataset.pcat; renderPartners(); }));
    function renderPartners() {
      document.querySelectorAll('.pcat-btn').forEach((btn) => {
        const active = btn.dataset.pcat === partnerCategoryFilter;
        btn.classList.toggle('bg-[var(--primary)]', active); btn.classList.toggle('text-[var(--primary-foreground)]', active);
        btn.classList.toggle('border-[var(--primary)]', active); btn.classList.toggle('bg-[var(--content)]', !active);
      });
      const activeAlert = state.alerts.find((a) => a.status !== 'Captured') || state.alerts[0];
      const list = getPartners().filter((p) => partnerCategoryFilter === 'ALL' || p.category === partnerCategoryFilter);
      $('partners-grid').innerHTML = list.map((p) => {
        const dot = p.category === 'Hotel' ? 'bg-[var(--chart-4)]' : p.category === 'Mechanic' ? 'bg-[var(--warning)]' : 'bg-[var(--chart-2)]';
        return '<div class="bg-[var(--card)] border border-[var(--border)] rounded-2xl p-4 flex flex-col gap-2.5">' +
          '<div class="flex items-start justify-between gap-2"><div class="min-w-0"><div class="flex items-center gap-1.5 text-xs text-[var(--muted-foreground)]"><span class="w-2.5 h-2.5 rounded-full ' + dot + '"></span><span>' + esc(p.category) + '</span></div><h3 class="text-sm font-bold truncate mt-0.5">' + esc(p.name) + '</h3><p class="text-xs text-[var(--muted-foreground)] truncate">' + esc(p.area) + '</p></div><button type="button" onclick="window.__editPartner(\'' + p.id + '\')" class="px-2 py-1 rounded-lg bg-[var(--content)] border border-[var(--border)] text-[11px] font-medium cursor-pointer shrink-0">Edit</button></div>' +
          '<div class="space-y-0.5 text-xs pt-1 border-t border-[var(--card-border)]"><div class="font-mono">📞 ' + esc(p.phone) + '</div></div>' +
          '<div class="grid grid-cols-2 gap-1.5 text-xs"><a href="tel:' + esc(p.phone.replace(/[^0-9+]/g, '')) + '" class="tap-target flex items-center justify-center rounded-xl bg-[var(--content)] border border-[var(--border)] font-semibold">Call</a><a href="' + (activeAlert ? buildWhatsAppUrl(p.phone, activeAlert) : '#') + '" target="_blank" rel="noopener" class="tap-target flex items-center justify-center rounded-xl bg-[#16a34a] text-white font-semibold">WhatsApp</a></div>' +
          '<button type="button" onclick="window.__locatePartner(\'' + p.id + '\')" class="tap-target w-full rounded-xl bg-[var(--content)] border border-[var(--border)] text-xs font-medium cursor-pointer">Locate on Map</button>' +
        '</div>';
      }).join('');
    }
    window.__locatePartner = (pid) => { selectedMapEntity = { kind: 'partner', id: pid }; setActiveTab('map'); const p = getPartners().find((x) => x.id === pid); if (p && leafletMap) leafletMap.setView([p.lat, p.lng], 14, { animate: true }); };
    window.__editPartner = (pid) => {
      if (!getActiveOfficer()) return;
      const p = getPartners().find((x) => x.id === pid); if (!p) return;
      editingPartnerId = pid; $('pe-title').textContent = 'Edit ' + p.name; $('pe-phone').value = p.phone || '';
      $('partner-edit-modal').classList.remove('hidden');
    };
    on($('pe-save-btn'), 'click', () => {
      const p = getPartners().find((x) => x.id === editingPartnerId); if (!p) return;
      p.phone = $('pe-phone').value.trim();
      save('sg_partners', p);
      persistState('Updated contact for ' + p.name); $('partner-edit-modal').classList.add('hidden'); renderAll(); showToast('Partner contact saved!', 'success');
    });

    window.__openLightbox = (title, src) => { if (!src) return; $('lightbox-title').textContent = title; $('lightbox-img').src = src; $('photo-lightbox').classList.remove('hidden'); };
    document.querySelectorAll('[data-close-modal]').forEach((btn) => on(btn, 'click', () => { const m = $(btn.dataset.closeModal); if (m) m.classList.add('hidden'); }));
    on($('reset-demo-btn'), 'click', () => { if (CLOUD) return showToast('Reset works in demo mode only', 'info'); state = createInitialState(); persistState('Demo reset'); renderAll(); showToast('Demo data restored', 'info'); });

    // Theme switcher
    function applyTheme(theme) {
      const allowed = { dark: 1, light: 1, command: 1, contrast: 1 };
      const next = allowed[theme] ? theme : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      document.querySelectorAll('[data-theme-select]').forEach((s) => { if (s.value !== next) s.value = next; });
      safeSetItem(THEME_KEY, next);
    }
    document.querySelectorAll('[data-theme-select]').forEach((s) => on(s, 'change', (e) => applyTheme(e.target.value)));

    // Boot cleanly
    applyTheme(document.documentElement.getAttribute('data-theme') || 'dark');
    updateRewardChips();
    updatePlateGateUI();
    if (CLOUD) document.querySelectorAll('[data-fill-officer]').forEach((b) => b.classList.add('hidden'));
    updateLoginRateLimitUI(getRateLimitKey($('login-id') ? $('login-id').value : ''));
    setCloudStatusPill(false);
    pullSupabaseData();
    subscribeSupabaseRealtime();
  })();
  