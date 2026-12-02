import { Suspense } from "react";
import { Outlet, useLocation } from "react-router-dom";
import EntryFormPending from "./EntryFormPending";

export default function PassportAuthLayout() {
  const { key } = useLocation();
  return (
    <main id="main-content" className="entry-form-main" tabIndex={-1}>
      <div className="form-surface">
        <Suspense fallback={<EntryFormPending />}>
          <Outlet key={key} />
        </Suspense>
      </div>
    </main>
  );
}
