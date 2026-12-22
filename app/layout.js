import { Inter, JetBrains_Mono } from 'next/font/google';
import './globals.css';

const inter = Inter({
  subsets: ['latin'],
  display: 'swap',
  variable: '--font-sans',
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ['latin'],
  display: 'swap',
  variable: '--font-mono',
});

const siteUrl = (
  process.env.NEXT_PUBLIC_SITE_URL || 'http://localhost:3000'
).replace(/\/$/, '');

const title = 'WebSSH — SSH Terminal & File Manager in Your Browser';
const description =
  'Connect to any Linux server from your browser. WebSSH gives you a fast xterm.js terminal, password or private-key login (root by default), and a full SFTP file manager — no software to install. Deploy free on Vercel.';

export const metadata = {
  metadataBase: new URL(siteUrl),
  title: {
    default: title,
    template: '%s | WebSSH',
  },
  description,
  keywords: [
    'web ssh',
    'ssh client online',
    'browser ssh terminal',
    'xterm.js terminal',
    'sftp file manager online',
    'connect vps from browser',
    'linux terminal online',
    'ssh root login',
    'next.js ssh',
  ],
  authors: [{ name: 'Its2Pawan', url: 'https://github.com/Its2Pawan' }],
  creator: 'Its2Pawan',
  publisher: 'Its2Pawan',
  category: 'technology',
  alternates: { canonical: '/' },
  robots: {
    index: true,
    follow: true,
    googleBot: {
      index: true,
      follow: true,
      'max-image-preview': 'large',
      'max-snippet': -1,
    },
  },
  openGraph: {
    type: 'website',
    locale: 'en_US',
    url: '/',
    siteName: 'WebSSH',
    title,
    description,
    images: [
      {
        url: '/og.svg',
        width: 1200,
        height: 630,
        alt: 'WebSSH — SSH terminal and file manager in your browser',
      },
    ],
  },
  twitter: {
    card: 'summary_large_image',
    title,
    description,
    images: ['/og.svg'],
  },
  icons: { icon: '/icon.svg' },
  manifest: '/manifest.webmanifest',
};

export const viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: '#070b14',
};

const jsonLd = {
  '@context': 'https://schema.org',
  '@type': 'SoftwareApplication',
  name: 'WebSSH',
  applicationCategory: 'DeveloperApplication',
  operatingSystem: 'Web',
  url: siteUrl,
  description,
  author: { '@type': 'Person', name: 'Its2Pawan' },
  offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
  featureList: [
    'Browser SSH terminal powered by xterm.js',
    'Password and private-key authentication',
    'SFTP file manager with upload, download and editor',
    'One-click Vercel deployment',
  ],
};

export default function RootLayout({ children }) {
  return (
    <html lang="en" className={inter.variable + ' ' + jetbrainsMono.variable}>
      <body>
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
        />
        {children}
      </body>
    </html>
  );
}
