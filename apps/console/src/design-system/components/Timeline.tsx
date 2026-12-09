import { useId, useState, type ReactNode, type Ref } from 'react';
import type { SemanticTone } from '../colors';
import { AgentAvatar } from './AgentAvatar';
import { EmptyState } from './EmptyState';
import { StatusIndicator } from './StatusIndicator';
import './composites.css';

export interface TimelineStageItem {
  readonly id: string;
  readonly index: number;
  readonly title: string;
  readonly statusLabel: string;
  readonly statusTone: SemanticTone;
  readonly active?: boolean | undefined;
  readonly assigneeName?: string | null | undefined;
  readonly assigneeRole?: string | null | undefined;
  readonly summary?: string | null | undefined;
  readonly metaText?: string | null | undefined;
  readonly blockedReason?: string | null | undefined;
  readonly expandableContent?: ReactNode;
  readonly defaultExpanded?: boolean | undefined;
  readonly actions?: ReactNode;
  readonly itemRef?: Ref<HTMLLIElement> | undefined;
}

export interface TimelineProps {
  readonly stages: readonly TimelineStageItem[];
  readonly emptyText?: string | undefined;
  readonly className?: string | undefined;
}

export function Timeline({ stages, emptyText, className }: TimelineProps) {
  const baseId = useId();
  const [expandedOverrides, setExpandedOverrides] = useState<Readonly<Record<string, boolean>>>({});

  if (stages.length === 0) {
    return (
      <EmptyState
        title={emptyText ?? '暂无执行阶段'}
        description="任务开始推进后，各执行阶段的进度、负责人与产出将按顺序展示在这里。"
        {...(className !== undefined ? { className } : {})}
      />
    );
  }

  const zeroIndexed = stages[0]?.index === 0;
  const listClasses = ['ds-timeline', className?.trim() ?? ''].filter(Boolean).join(' ');

  const toggleStage = (stageId: string, currentExpanded: boolean): void => {
    setExpandedOverrides((prev) => ({
      ...prev,
      [stageId]: !currentExpanded,
    }));
  };

  return (
    <ol className={listClasses} aria-label="业务执行时间线">
      {stages.map((stage, pos) => {
        const isLast = pos === stages.length - 1;
        const displayIndex = zeroIndexed ? stage.index + 1 : stage.index;
        const hasExpandable = stage.expandableContent !== undefined && stage.expandableContent !== null;
        const isExpanded = expandedOverrides[stage.id] ?? stage.defaultExpanded === true;
        const detailsId = `${baseId}-stage-${pos}`;
        const hasAssignee =
          stage.assigneeName !== undefined &&
          stage.assigneeName !== null &&
          stage.assigneeName.trim().length > 0;
        const hasBlocked =
          stage.blockedReason !== undefined &&
          stage.blockedReason !== null &&
          stage.blockedReason.trim().length > 0;
        const hasSummary =
          stage.summary !== undefined && stage.summary !== null && stage.summary.trim().length > 0;
        const hasMeta =
          stage.metaText !== undefined && stage.metaText !== null && stage.metaText.trim().length > 0;
        const hasActions = stage.actions !== undefined && stage.actions !== null;

        const nodeClasses = [
          'ds-timeline-node',
          `ds-timeline-node--${stage.statusTone}`,
          stage.active === true ? 'ds-timeline-node--active' : '',
        ]
          .filter(Boolean)
          .join(' ');

        const cardClasses = [
          'ds-timeline-card',
          stage.active === true ? 'ds-timeline-card--active' : '',
          stage.statusTone === 'danger' ? 'ds-timeline-card--danger' : '',
        ]
          .filter(Boolean)
          .join(' ');

        const connectorClasses = [
          'ds-timeline-connector',
          stage.statusTone === 'success' ? 'ds-timeline-connector--done' : '',
        ]
          .filter(Boolean)
          .join(' ');

        return (
          <li
            key={stage.id}
            {...(stage.itemRef !== undefined ? { ref: stage.itemRef } : {})}
            data-timeline-stage-id={stage.id}
            className="ds-timeline-item"
          >
            <div className="ds-timeline-rail" aria-hidden="true">
              <span className={nodeClasses}>{displayIndex}</span>
              {!isLast && <span className={connectorClasses} />}
            </div>

            <div className={cardClasses}>
              <div className="ds-timeline-header">
                <div className="ds-timeline-title-group">
                  <h4 className="ds-timeline-title">{stage.title}</h4>
                  {(hasAssignee || hasMeta) && (
                    <div className="ds-timeline-submeta">
                      {hasAssignee && (
                        <span className="ds-timeline-assignee">
                          <AgentAvatar
                            name={stage.assigneeName!}
                            role={stage.assigneeRole ?? null}
                            size="sm"
                          />
                          <span>{stage.assigneeName}</span>
                          {stage.assigneeRole !== undefined &&
                            stage.assigneeRole !== null &&
                            stage.assigneeRole.trim().length > 0 && (
                              <span className="ds-timeline-assignee-role">
                                · {stage.assigneeRole.trim()}
                              </span>
                            )}
                        </span>
                      )}
                      {hasMeta && <span className="ds-timeline-meta-text">{stage.metaText}</span>}
                    </div>
                  )}
                </div>

                <StatusIndicator
                  label={stage.statusLabel}
                  tone={stage.statusTone}
                  pulse={stage.active === true}
                  size="sm"
                />
              </div>

              {hasSummary && <p className="ds-timeline-summary">{stage.summary}</p>}

              {hasBlocked && (
                <div className="ds-timeline-blocker" role="alert">
                  <span className="ds-timeline-blocker-label">当前卡点：</span>
                  <span>{stage.blockedReason}</span>
                </div>
              )}

              {(hasExpandable || hasActions) && (
                <div className="ds-timeline-controls">
                  <div>
                    {hasExpandable && (
                      <button
                        type="button"
                        className="ds-timeline-expand-btn"
                        aria-expanded={isExpanded}
                        aria-controls={detailsId}
                        onClick={() => toggleStage(stage.id, isExpanded)}
                      >
                        <span aria-hidden="true">{isExpanded ? '▾' : '▸'}</span>
                        <span>{isExpanded ? '收起执行详情' : '展开查看详情'}</span>
                      </button>
                    )}
                  </div>
                  {hasActions && <div className="ds-timeline-actions">{stage.actions}</div>}
                </div>
              )}

              {hasExpandable && isExpanded && (
                <div id={detailsId} className="ds-timeline-details">
                  {stage.expandableContent}
                </div>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
