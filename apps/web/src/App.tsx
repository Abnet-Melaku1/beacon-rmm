import { useCurrentUser } from './api/queries.js';
import { DevicesPage } from './DevicesPage.js';
import { LoginPage } from './LoginPage.js';

export function App() {
  const user = useCurrentUser();

  if (user.isPending) return <p className="page muted">Loading…</p>;
  if (user.isError) {
    return (
      <p className="page error" role="alert">
        Beacon could not be reached. Reload the page to try again.
      </p>
    );
  }
  return user.data ? <DevicesPage user={user.data} /> : <LoginPage />;
}
