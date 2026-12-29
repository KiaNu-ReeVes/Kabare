import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';

const api = async (url, options = {}) => {
  const response = await fetch(url, {
    credentials: 'same-origin',
    ...options,
    headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(options.headers || {}) }
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Request failed.');
  return data;
};

let socketClientReady;
function loadSocketClient() {
  if (window.io) return Promise.resolve();
  if (!socketClientReady) socketClientReady = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = '/socket.io/socket.io.js';
    script.onload = resolve;
    script.onerror = () => reject(new Error('Live connection failed to load.'));
    document.head.appendChild(script);
  });
  return socketClientReady;
}

function AuthPage() {
  const [mode, setMode] = useState('login');
  const [username, setUsername] = useState('');
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const registering = mode === 'register';

  async function submit(event) {
    event.preventDefault();
    setBusy(true); setError('');
    const payload = registering
      ? { username: username.trim(), email: identifier.trim(), password }
      : { identifier: identifier.trim(), password };
    try {
      await api(`/api/auth/${mode}`, { method: 'POST', body: JSON.stringify(payload) });
      const invite = new URLSearchParams(location.search).get('invite');
      const pathInvite = location.pathname.startsWith('/invite/') ? location.pathname.split('/').pop() : '';
      location.assign(invite || pathInvite ? `/invite/${encodeURIComponent(invite || pathInvite)}` : '/app');
    } catch (err) {
      setError(err.message || 'Could not connect to the server.'); setBusy(false);
    }
  }

  useEffect(() => {
    const stylesheet = document.createElement('link');
    stylesheet.rel = 'stylesheet';
    stylesheet.href = '/landing.css';
    document.head.appendChild(stylesheet);
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
    return () => stylesheet.remove();
  }, []);

  return <div className="shell">
    <header><div className="brand"><div className="mark">K</div><span>KAVARE</span></div><div className="header-note"><span className="live" />A place to talk and play</div></header>
    <main>
      <section className="copy"><div className="eyebrow">Community, your way</div><h1>Your people.<br /><span>Every day, together.</span></h1><p>Make a comfortable space for your friends. Talk, play, and share the moments that matter.</p><div className="features"><div className="feature"><i>◉</i> Voice and video chat</div><div className="feature"><i>↗</i> Screen sharing</div><div className="feature"><i>✳</i> Always-on chat</div></div></section>
      <section className="join-card" aria-labelledby="join-title"><div className="card-heading"><div><h2 id="join-title">{registering ? 'Welcome to KAVARE' : 'Welcome back'}</h2><p>{registering ? 'Create an account and find your people.' : 'Sign in to KAVARE and pick up where you left off.'}</p></div><div className="card-icon">✦</div></div>
        <div className="auth-tabs" role="tablist" aria-label="Sign in or create an account"><button type="button" role="tab" aria-selected={!registering} className={`auth-tab ${!registering ? 'active' : ''}`} onClick={() => { setMode('login'); setError(''); }}>Sign in</button><button type="button" role="tab" aria-selected={registering} className={`auth-tab ${registering ? 'active' : ''}`} onClick={() => { setMode('register'); setError(''); }}>Create account</button></div>
        {error && <p className="auth-error visible" role="alert">{error}</p>}
        <form className="auth-form" onSubmit={submit}>
          {registering && <div><label htmlFor="username">Username</label><div className="input-wrap"><span className="symbol">♙</span><input id="username" value={username} onChange={e => setUsername(e.target.value)} placeholder="e.g. arya" maxLength="32" autoComplete="username" required /></div></div>}
          <label htmlFor="identifier">{registering ? 'Email' : 'Email or username'}</label><div className="input-wrap"><span className="symbol">✉</span><input id="identifier" value={identifier} onChange={e => setIdentifier(e.target.value)} type={registering ? 'email' : 'text'} placeholder={registering ? 'name@example.com' : 'Email or username'} maxLength="254" autoComplete={registering ? 'email' : 'username'} required /></div>
          <label htmlFor="password">Password</label><div className="input-wrap"><span className="symbol">⌑</span><input id="password" value={password} onChange={e => setPassword(e.target.value)} type="password" placeholder="At least 8 characters" minLength="8" maxLength="200" autoComplete={registering ? 'new-password' : 'current-password'} required /></div>
          <button className="join-button" type="submit" disabled={busy}><span>{busy ? 'Please wait…' : registering ? 'Create account' : 'Sign in to KAVARE'}</span><span>→</span></button>
        </form><p className="auth-alt">Your account is protected with an encrypted password</p>
      </section>
    </main><footer className="bottom"><span>© KAVARE · Make room for the conversation</span><span className="status"><i className="live" /><b>Ready when you are</b></span></footer>
  </div>;
}

function MainApp() {
  const host = useRef(null);
  useEffect(() => {
    const invite = location.pathname.startsWith('/invite/') ? decodeURIComponent(location.pathname.split('/').pop()) : '';
    document.body.dataset.invite = invite;
    let active = true;
    (async () => {
      try {
        const response = await fetch('/app-shell.html', { credentials: 'same-origin' });
        if (!response.ok) throw new Error('The app could not be loaded.');
        const markup = await response.text();
        if (!active || !host.current) return;
        host.current.innerHTML = markup;
        await loadSocketClient();
        const script = document.createElement('script');
        script.src = '/app.js';
        script.async = true;
        document.body.appendChild(script);
      } catch (err) {
        if (active && host.current) host.current.textContent = err.message;
      }
    })();
    return () => { active = false; };
  }, []);
  return <div ref={host} />;
}

function LegacyRoom() {
  const host = useRef(null);
  useEffect(() => {
    const roomId = decodeURIComponent(location.pathname.split('/').pop() || 'room1');
    const username = new URLSearchParams(location.search).get('user') || `user_${Math.floor(Math.random() * 1000)}`;
    document.body.dataset.roomId = roomId.slice(0, 100);
    document.body.dataset.username = username.slice(0, 50);
    document.body.classList.add('legacy-room-page');
    const stylesheet = document.createElement('link');
    stylesheet.rel = 'stylesheet'; stylesheet.href = '/room.css'; document.head.appendChild(stylesheet);
    let active = true;
    (async () => {
      const response = await fetch('/room-template.html');
      if (!response.ok) throw new Error('The room could not be loaded.');
      const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
      const markup = (await response.text()).replaceAll('__ROOM_ID__', escapeHtml(roomId)).replaceAll('__USERNAME__', escapeHtml(username));
      if (!active || !host.current) return;
      host.current.innerHTML = markup;
      await loadSocketClient();
      const script = document.createElement('script');
      script.src = '/room.js'; script.async = true; document.body.appendChild(script);
    })().catch(err => { if (active && host.current) host.current.textContent = err.message; });
    return () => { active = false; document.body.classList.remove('legacy-room-page'); stylesheet.remove(); };
  }, []);
  return <div ref={host} />;
}

function App() {
  const isApp = location.pathname === '/app' || location.pathname.startsWith('/invite/');
  const isRoom = location.pathname.startsWith('/room/');
  const [page, setPage] = useState(isApp ? 'loading' : isRoom ? 'room' : 'auth');
  useEffect(() => {
    if (!isApp) return;
    api('/api/me').then(({ user }) => setPage(user ? 'app' : 'auth')).catch(() => setPage('auth'));
  }, [isApp]);
  if (page === 'loading') return <div className="react-loading">KAVARE</div>;
  if (page === 'app') return <MainApp />;
  if (page === 'room') return <LegacyRoom />;
  return <AuthPage />;
}

createRoot(document.getElementById('root')).render(<App />);
