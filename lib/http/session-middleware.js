function createSessionMiddleware(authService, parseCookies, cookieName) {
    return async (req, res, next) => {
        try {
            const sid = parseCookies(req.headers.cookie)[cookieName];
            req.currentUser = await authService.currentUser(sid);
            req.user = req.currentUser;
            next();
        } catch (error) {
            next(error);
        }
    };
}

module.exports = { createSessionMiddleware };
