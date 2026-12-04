import type { ReactNode } from 'react';
import { RoutedContentLibrary } from '@/components/admin/theory/content-library';

export default function Layout({ children }: { children: ReactNode }) {
  return <><RoutedContentLibrary resource="questions" />{children}</>;
}
