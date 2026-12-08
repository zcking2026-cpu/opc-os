import type * as React from 'react';

export interface DataTableColumn<T> {
  readonly key: string;
  readonly header: string;
  readonly align?: 'left' | 'right' | 'center' | undefined;
  readonly width?: string | undefined;
  readonly render: (row: T, index: number) => React.ReactNode;
}

export interface DataTableProps<T> {
  readonly columns: readonly DataTableColumn<T>[];
  readonly rows: readonly T[];
  readonly rowKey: (row: T, index: number) => string;
  readonly emptyText?: string | undefined;
  readonly compact?: boolean | undefined;
  readonly className?: string | undefined;
}

export function DataTable<T>({
  columns,
  rows,
  rowKey,
  emptyText = '暂无数据',
  compact = false,
  className,
}: DataTableProps<T>): React.JSX.Element {
  const containerClasses = [
    'ds-table-container',
    compact ? 'ds-table-container--compact' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className={containerClasses}>
      <div className="ds-table-scroll" tabIndex={0} role="region" aria-label="可横向滚动的数据表格">
        <table className="ds-table">
          <thead>
            <tr>
              {columns.map((column) => {
                const align = column.align ?? 'left';
                return (
                  <th
                    key={column.key}
                    scope="col"
                    className={`ds-table-th ds-table-align--${align}`}
                    {...(column.width !== undefined ? { style: { width: column.width } } : {})}
                  >
                    {column.header}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colSpan={Math.max(columns.length, 1)} className="ds-table-empty">
                  {emptyText}
                </td>
              </tr>
            ) : (
              rows.map((row, rowIndex) => (
                <tr key={rowKey(row, rowIndex)} className="ds-table-row">
                  {columns.map((column) => {
                    const align = column.align ?? 'left';
                    return (
                      <td key={column.key} className={`ds-table-td ds-table-align--${align}`}>
                        {column.render(row, rowIndex)}
                      </td>
                    );
                  })}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
