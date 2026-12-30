const DEFAULT_STUN_URL = 'stun:stun.l.google.com:19302';

function parseUrls(value) {
    return String(value || '')
        .split(',')
        .map(url => url.trim())
        .filter(Boolean);
}

function getIceServers(env = process.env) {
    const stunUrls = parseUrls(env.RTC_STUN_URLS || DEFAULT_STUN_URL);
    const iceServers = stunUrls.length ? [{ urls: stunUrls }] : [];
    const turnUrls = parseUrls(env.RTC_TURN_URLS);
    const username = String(env.RTC_TURN_USERNAME || '').trim();
    const credential = String(env.RTC_TURN_CREDENTIAL || '').trim();

    if (turnUrls.length && username && credential) {
        iceServers.push({ urls: turnUrls, username, credential });
    }

    return iceServers;
}

module.exports = { getIceServers };
