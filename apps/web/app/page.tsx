import { redirect } from 'next/navigation';

// There is no landing page: the domain opens the dashboard. A visitor who is
// not signed in is sent on from /home to /login by middleware.ts.
export default function RootPage() {
  redirect('/home');
}
