import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Banquet Bucks | Analytics',
  description: 'Run the company banquet auction and awards voting.',
};

export default function BanquetBucksLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return children;
}
