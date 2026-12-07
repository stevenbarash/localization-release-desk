import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import './desk.css';

export const metadata: Metadata = {
  title: 'Localization Release Desk',
  description: 'Review Russian storefront copy against the English returns policy before publishing.',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return <html lang="en"><body>{children}</body></html>;
}
