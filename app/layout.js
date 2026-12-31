import './globals.css';
export const metadata = { title: 'FR U Logistics - Ops Dashboard', description: 'Support, assignment, admin and reports for FR U Logistics',
  icons: { icon: '/fru-logo.svg', shortcut: '/fru-logo.svg' } };
export default function RootLayout({ children }) {
  return (<html lang="en"><body>{children}</body></html>);
}
