import { matchPath } from "react-router-dom";

// Vite waits for a chunk's CSS on its first import only. React.lazy must use
// that same promise, including its rejection if a stylesheet could not load.
function sharedImport<T>(load: () => Promise<T>) {
  let pending: Promise<T> | undefined;
  return () => pending ??= load();
}

export const loadSecurity = sharedImport(() => import("../pages/AccountSecurity"));
export const loadAccount = sharedImport(() => import("../pages/Account"));
export const loadSchool = sharedImport(() => import("../pages/Settings"));
export const loadAuthorize = sharedImport(() => import("../pages/OAuthAuthorize"));
export const loadAdmin = sharedImport(() => import("../components/AdminAuthentication"));
export const loadRegister = sharedImport(() => import("../pages/Register"));

const initialRoutes = {
  "/oauth/authorize": loadAuthorize,
  "/settings/security/*": loadSecurity,
  "/settings": loadAccount,
  "/settings/cqu": loadSchool,
  "/admin/*": loadAdmin,
};

// Only fetch code here. Protected components request data after the guards pass.
export function preloadInitialRoute(pathname: string) {
  return Object.entries(initialRoutes).find(([path]) => matchPath(path, pathname))?.[1]();
}
