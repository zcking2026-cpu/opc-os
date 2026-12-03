import { Component, type ErrorInfo, type ReactNode } from 'react';
import { ErrorState } from '../design-system/components';

export interface RouteErrorBoundaryProps {
  readonly resetKey: string;
  readonly children: ReactNode;
}

interface RouteErrorBoundaryState {
  readonly error: Error | null;
}

export class RouteErrorBoundary extends Component<
  RouteErrorBoundaryProps,
  RouteErrorBoundaryState
> {
  override state: RouteErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): RouteErrorBoundaryState {
    return { error };
  }

  override componentDidUpdate(prevProps: RouteErrorBoundaryProps): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error !== null) {
      this.setState({ error: null });
    }
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Error state is surfaced cleanly to the user via fallback UI.
  }

  override render(): ReactNode {
    if (this.state.error !== null) {
      return (
        <div style={{ padding: '24px' }}>
          <ErrorState
            title="页面渲染遇到意外错误"
            message={this.state.error.message || '未知前端异常，请尝试重新加载本页面。'}
            onRetry={() => this.setState({ error: null })}
            retryLabel="重新渲染页面"
          />
        </div>
      );
    }
    return this.props.children;
  }
}
