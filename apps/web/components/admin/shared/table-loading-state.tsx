import { TableCell, TableRow } from '@/components/ui/table';

interface TableLoadingStateProps {
  columnCount: number;
  rowCount: number;
  label: string;
}

export function TableLoadingState({ columnCount, rowCount, label }: TableLoadingStateProps) {
  return (
    <TableRow data-load-pending="" data-testid="table-loading-row" className="hover:bg-transparent">
      <TableCell colSpan={columnCount} style={{ height: `${rowCount * 2}rem` }}>
        <span aria-label={label} aria-busy="true" className="sr-only" role="status">{label}</span>
      </TableCell>
    </TableRow>
  );
}
