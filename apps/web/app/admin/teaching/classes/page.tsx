'use client';

import { useSearchParams } from 'next/navigation';
import { TeachingClassesScreen } from '../../../../components/admin/teaching-classes-screen';

export default function TeachingClassesPage() {
  return <TeachingClassesScreen initialQuery={useSearchParams().toString()} />;
}
