function createSocketAuthMiddleware(authService, parseCookies, cookieName) {
    return async (socket, next) => {
        try {
            const sid = parseCookies(socket.handshake.headers.cookie)[cookieName];
            // Socket.IO also serves the legacy public room flow, which historically
            // accepted anonymous sockets. A bad/expired cookie stays anonymous.
            if (!sid) return next();
            const user = await authService.validateSession(sid);
            if (!user) return next();
            socket.data.user = user;
            socket.data.sessionId = sid;
            next();
        } catch (error) {
            next(error);
        }
    };
}

module.exports = { createSocketAuthMiddleware };
