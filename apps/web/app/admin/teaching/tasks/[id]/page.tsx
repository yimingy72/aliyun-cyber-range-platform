import { TeacherTasks } from '@/components/admin/theory/teacher-tasks';
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  return <TeacherTasks id={(await params).id} />;
}
