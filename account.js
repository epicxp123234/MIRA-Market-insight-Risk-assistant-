/* Supabase Auth for MIRA personal workspaces. Server-side project credentials never reach the browser. */
(() => {
  const SESSION_KEY = "mira-supabase-session-v1";
  const LEGACY_KEY = "mira-workspace-id";
  const ADMIN_KEY = "mira-admin-token";
  const originalFetch = window.fetch.bind(window);
  let configPromise;
  let refreshPromise;
  let emailConfirmationPromise=Promise.resolve(null);
  let adminPrompted = false;

  function readSession() {
    try { return JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null"); }
    catch (_) { return null; }
  }
  function saveSession(value) {
    if (value && value.access_token) sessionStorage.setItem(SESSION_KEY, JSON.stringify(value));
    else sessionStorage.removeItem(SESSION_KEY);
  }
  function loadConfig() {
    if (!configPromise) configPromise = originalFetch("/api/auth/config", {cache:"no-store"})
      .then(r => r.json()).catch(() => ({enabled:false, message:"Could not load account settings."}));
    return configPromise;
  }
  function isAdminPath(path, method) {
    return method !== "GET" && ["/api/agent","/api/nasdaq","/api/brain","/api/model/train","/api/train","/api/scan","/api/market-data/config","/api/paper-trade/toggle","/api/paper-trade/config","/api/overnight","/api/target","/api/paper-trade/sync"].includes(path);
  }
  function makeHeaders(input, init) {
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    new Headers((init && init.headers) || {}).forEach((v,k) => headers.set(k,v));
    return headers;
  }
  function legacyWorkspaceId() {
    let id=localStorage.getItem(LEGACY_KEY);
    if (!id) {
      id=crypto.randomUUID ? crypto.randomUUID() : "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g,c=>{const r=Math.random()*16|0;return(c==="x"?r:(r&3|8)).toString(16)});
      localStorage.setItem(LEGACY_KEY,id);
    }
    return id;
  }
  async function refreshSession() {
    if (refreshPromise) return refreshPromise;
    refreshPromise = (async () => {
    const old = readSession();
    if (!old || !old.refresh_token) return false;
    const cfg = await loadConfig();
    if (!cfg.enabled) return false;
    try {
      const r = await request("/api/auth/token?grant_type=refresh_token", {
        method:"POST", headers:{"Content-Type":"application/json"},
        body:JSON.stringify({refresh_token:old.refresh_token})
      });
      const next = await r.json();
      if (!r.ok || !next.access_token) { saveSession(null); emitChange(); return false; }
      saveSession(next); return true;
    } catch (_) { return false; }
    })();
    try { return await refreshPromise; }
    finally { refreshPromise=null; }
  }
  async function request(input, init) {
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    const method = String((init && init.method) || (input instanceof Request ? input.method : "GET")).toUpperCase();
    const sameApi = url.origin === location.origin && url.pathname.startsWith("/api/");
    if (sameApi && !url.pathname.startsWith("/api/auth/")) await emailConfirmationPromise;
    let headers = makeHeaders(input, init);
    let session = readSession();
    const authGrant = sameApi && ["/api/auth/config","/api/auth/signup","/api/auth/token","/api/auth/verify"].includes(url.pathname);
    if (sameApi && !authGrant && session && session.access_token) headers.set("Authorization", "Bearer " + session.access_token);
    if (sameApi && ["localhost","127.0.0.1","::1"].includes(location.hostname) && ["/api/theses","/api/thesis-evidence","/api/portfolio"].includes(url.pathname)) headers.set("X-MIRA-Workspace",legacyWorkspaceId());
    const admin = sameApi && isAdminPath(url.pathname,method);
    let adminToken = admin ? sessionStorage.getItem(ADMIN_KEY) : "";
    if (adminToken) headers.set("X-Admin-Token",adminToken);
    const options = {...(init || {}),headers};
    let response = await originalFetch(input,options);
    if (sameApi && !url.pathname.startsWith("/api/auth/") && response.status === 401 && session && session.refresh_token && await refreshSession()) {
      session = readSession(); headers = makeHeaders(input,init); headers.set("Authorization","Bearer "+session.access_token);
      if (adminToken) headers.set("X-Admin-Token",adminToken);
      response = await originalFetch(input,{...(init || {}),headers});
    }
    if (admin && response.status === 403 && !adminPrompted && (await loadConfig()).owner_controls_enabled) {
      adminPrompted = true;
      const entered = window.prompt("Owner control only. Enter the MIRA_ADMIN_TOKEN configured on the server:");
      if (entered) {
        sessionStorage.setItem(ADMIN_KEY,entered.trim());
        headers = makeHeaders(input,init); headers.set("X-Admin-Token",entered.trim());
        if (session && session.access_token) headers.set("Authorization","Bearer "+session.access_token);
        response = await originalFetch(input,{...(init || {}),headers});
        if (response.status === 403) sessionStorage.removeItem(ADMIN_KEY);
      }
      adminPrompted = false;
    }
    return response;
  }

  async function authCall(path, body) {
    const cfg = await loadConfig();
    if (!cfg.enabled) throw new Error("Accounts are not configured on this MIRA server yet.");
    const r = await request(path, {
      method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(body)
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.msg || data.message || data.error_description || data.error || "Account request failed.");
    return data;
  }

  async function restoreEmailConfirmation() {
    const fragment=new URLSearchParams(location.hash.replace(/^#/,""));
    const accessToken=fragment.get("access_token"), refreshToken=fragment.get("refresh_token");
    if (fragment.get("error") || fragment.get("error_code")) {
      const message=fragment.get("error_description") || fragment.get("error_code") || "The confirmation link is no longer valid.";
      history.replaceState(null,"",location.pathname+location.search);
      return {message:"Email confirmation failed: "+message};
    }
    if (accessToken && refreshToken) {
      const expiresIn=Number(fragment.get("expires_in")||0);
      saveSession({access_token:accessToken,refresh_token:refreshToken,token_type:fragment.get("token_type")||"bearer",expires_in:expiresIn,expires_at:expiresIn?Math.floor(Date.now()/1000)+expiresIn:undefined});
      history.replaceState(null,"",location.pathname+location.search);
      return {message:"Email confirmed. Your private workspace is ready."};
    }
    const params=new URLSearchParams(location.search);
    const tokenHash=params.get("token_hash"), type=params.get("type");
    if (!tokenHash) return null;
    const clean=new URL(location.href); clean.searchParams.delete("token_hash"); clean.searchParams.delete("type");
    history.replaceState(null,"",clean.pathname+clean.search+clean.hash);
    if (!["email","signup"].includes(type) || tokenHash.length>512) return {message:"That confirmation link is invalid. Return to MIRA and sign in, or request a new confirmation email."};
    try {
      const data=await authCall("/api/auth/verify",{token_hash:tokenHash,type});
      if (data.access_token) saveSession(data);
      return {message:data.access_token?"Email confirmed. Your private workspace is ready.":"Email confirmed. Sign in to open your private workspace."};
    } catch (err) {
      return {message:"Email confirmation could not be completed: "+err.message};
    }
  }

  emailConfirmationPromise=restoreEmailConfirmation();

  function emitChange() { window.dispatchEvent(new CustomEvent("mira-auth-changed",{detail:{user:readSession() && readSession().user || null}})); }
  async function signIn(email,password) {
    const data = await authCall("/api/auth/token?grant_type=password",{email,password});
    saveSession(data); emitChange(); return data;
  }
  async function signUp(email,password) {
    const data = await authCall("/api/auth/signup",{email,password});
    if (data.access_token) { saveSession(data); emitChange(); }
    return data;
  }
  async function signOut() {
    const s=readSession(), cfg=await loadConfig();
    if (s && s.access_token && cfg.enabled) {
      try { await request("/api/auth/logout",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"}); } catch (_) {}
    }
    saveSession(null); sessionStorage.removeItem(ADMIN_KEY); emitChange();
  }

  async function mount() {
    const main=document.querySelector("main");
    if (!main) return;
    const style=document.createElement("style");
    style.textContent=".mira-account{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin:0 0 12px;padding:11px 13px;border:1px solid #1c2a3b;border-radius:10px;background:#0b1421;color:#e6edf7;font:12px/1.45 system-ui}.mira-account strong{display:block}.mira-account small{color:#8292a6}.mira-account form{display:flex;gap:7px;flex-wrap:wrap;align-items:center}.mira-account input{background:#080f18;color:#e6edf7;border:1px solid #263549;border-radius:7px;padding:7px 9px;min-width:150px}.mira-account button{background:#12332f;color:#26d7c0;border:1px solid #35736b;border-radius:7px;padding:7px 10px;cursor:pointer}.mira-account button.secondary{background:#111b29;color:#e6edf7;border-color:#263549}.mira-account .account-status{flex-basis:100%;color:#f1c16b}.mira-account .account-status:empty{display:none}";
    document.head.append(style);
    const box=document.createElement("section"); box.className="mira-account"; box.setAttribute("aria-label","MIRA account and private workspace");
    const info=document.createElement("div"), title=document.createElement("strong"), copy=document.createElement("small");
    title.textContent="Private research workspace"; copy.textContent="Saved theses and holdings belong to your signed-in account. Shared market data and model outputs remain common."; info.append(title,copy);
    const controls=document.createElement("div"), form=document.createElement("form"); form.autocomplete="on";
    const email=document.createElement("input"); email.type="email"; email.placeholder="Email"; email.autocomplete="username"; email.required=true;
    const password=document.createElement("input"); password.type="password"; password.placeholder="Password"; password.autocomplete="current-password"; password.required=true; password.minLength=8;
    const login=document.createElement("button"); login.type="submit"; login.textContent="Sign in";
    const signup=document.createElement("button"); signup.type="button"; signup.className="secondary"; signup.textContent="Create account";
    form.append(email,password,login,signup);
    const signed=document.createElement("span"), logout=document.createElement("button"); logout.type="button"; logout.className="secondary"; logout.textContent="Sign out";
    const importOld=document.createElement("button"); importOld.type="button"; importOld.className="secondary"; importOld.textContent="Import this browser's older workspace";
    const status=document.createElement("div"); status.className="account-status"; status.setAttribute("role","status");
    controls.append(form,signed,logout,importOld); box.append(info,controls,status); main.insertBefore(box,main.firstChild);
    const [cfg,confirmation]=await Promise.all([loadConfig(),emailConfirmationPromise]);
    function render() {
      const s=readSession(), configured=!!cfg.enabled;
      copy.textContent=(!configured&&["localhost","127.0.0.1","::1"].includes(location.hostname))?"Local mode keeps notes in this browser. The hosted service uses signed-in accounts for private data.":"Saved theses and holdings belong to your signed-in account. Shared market data and model outputs remain common.";
      form.hidden=!configured||!!(s&&s.access_token);
      signed.hidden=!(s&&s.access_token); logout.hidden=!(s&&s.access_token);
      signed.textContent=s&&s.user?"Signed in · "+(s.user.email||"account"):"Signed in";
      importOld.hidden=!(configured&&s&&s.access_token&&localStorage.getItem(LEGACY_KEY));
      if (!configured && ["localhost","127.0.0.1","::1"].includes(location.hostname)) status.textContent="Local-only browser workspace. Set Supabase Auth on the hosted service to use the same private account across devices.";
      else if (!configured) status.textContent="Account login is not configured. Set SUPABASE_URL and the server-only SUPABASE_SERVICE_ROLE_KEY (or SUPABASE_SECRET_KEY) in the hosting environment.";
      else if (!cfg.durable_storage) status.textContent="Warning: persistent Supabase storage is not configured; personal data may be lost when the server restarts.";
      else if (confirmation) { status.dataset.keep="1"; status.textContent=confirmation.message; }
      else if (!status.dataset.keep) status.textContent="Private workspace requires sign-in. News, market observations, and the shared model are not private account data.";
    }
    render();
    form.addEventListener("submit",async e=>{e.preventDefault();status.dataset.keep="";status.textContent="Signing in…";try{await signIn(email.value.trim(),password.value);password.value="";status.textContent="Signed in. Your private workspace is ready.";status.dataset.keep="1";render();}catch(err){status.textContent=err.message;status.dataset.keep="1";}});
    signup.addEventListener("click",async()=>{status.textContent="Creating account…";status.dataset.keep="1";try{const data=await signUp(email.value.trim(),password.value);password.value="";if(data.access_token){status.textContent="Account created and signed in.";}else{status.textContent="Account created. Check your email to confirm it, then sign in.";}render();}catch(err){status.textContent=err.message;}});
    logout.addEventListener("click",async()=>{await signOut();status.dataset.keep="1";status.textContent="Signed out. Your account data remains saved privately.";render();});
    importOld.addEventListener("click",async()=>{const legacy=localStorage.getItem(LEGACY_KEY);if(!legacy)return;status.textContent="Importing older browser data into this signed-in account…";status.dataset.keep="1";try{const r=await request("/api/workspace/migrate",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({workspace_id:legacy})});const d=await r.json();if(!r.ok)throw new Error(d.error||"Import failed.");localStorage.removeItem(LEGACY_KEY);status.textContent="Imported "+d.theses+" theses and "+d.holdings+" holdings. They are now attached to this account.";importOld.hidden=true;emitChange();}catch(err){status.textContent="Could not import the old workspace: "+err.message;}});
    window.addEventListener("mira-auth-changed",render);
    window.addEventListener("mira-auth-changed",e=>{if(e.detail&&e.detail.user){status.dataset.keep="1";status.textContent="Signed in. Your private workspace is ready.";}});
  }

  window.MIRAAuth={fetch:request,signIn,signUp,signOut,readSession,loadConfig};
  window.fetch=request;
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded",mount,{once:true}); else mount();
})();
