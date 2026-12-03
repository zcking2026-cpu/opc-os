import { useRouter } from './router';
import { DesignSystemShowcase } from '../design-system/components';
import { useOpsRefresh } from '../layouts/OperationsLayout';
import { HomePage } from '../features/home/HomePage';
import { ConversationWorkspacePage } from '../features/conversations';
import { MyTasksPage } from '../features/tasks/MyTasksPage';
import { TaskDetailPage } from '../features/tasks/TaskDetailPage';
import { ApprovalsPage } from '../features/approvals/ApprovalsPage';
import { DeliverablesPage } from '../features/deliverables/DeliverablesPage';
import { SettingsPage } from '../features/settings/SettingsPage';
import { OpsAgentsOrgPage } from '../features/ops/OpsAgentsOrgPage';
import { OpsCapabilitiesMcpPage } from '../features/ops/OpsCapabilitiesMcpPage';
import { OpsModelsRoutingPage } from '../features/ops/OpsModelsRoutingPage';
import { OpsMemoryKnowledgePage } from '../features/ops/OpsMemoryKnowledgePage';
import { OpsExecutionRuntimePage } from '../features/ops/OpsExecutionRuntimePage';
import { OpsGovernanceSecurityPage } from '../features/ops/OpsGovernanceSecurityPage';
import { OpsEvolutionLabPage } from '../features/ops/OpsEvolutionLabPage';
import { OpsSystemOpsPage } from '../features/ops/OpsSystemOpsPage';

export function OpsRouteContent() {
  const { route } = useRouter();
  const { opsRefreshSeq } = useOpsRefresh();
  if (route.space !== 'ops') {
    return null;
  }
  switch (route.category) {
    case 'agents':
      return <OpsAgentsOrgPage />;
    case 'capabilities':
      return <OpsCapabilitiesMcpPage />;
    case 'models':
      return <OpsModelsRoutingPage />;
    case 'memory':
      return <OpsMemoryKnowledgePage />;
    case 'execution':
      return <OpsExecutionRuntimePage refreshTrigger={opsRefreshSeq} />;
    case 'governance':
      return <OpsGovernanceSecurityPage refreshTrigger={opsRefreshSeq} />;
    case 'evolution':
      return <OpsEvolutionLabPage refreshTrigger={opsRefreshSeq} />;
    case 'system':
      return <OpsSystemOpsPage refreshTrigger={opsRefreshSeq} />;
    case 'design-system':
      return <DesignSystemShowcase />;
  }
}

export function WorkspaceRouteContent() {
  const { route } = useRouter();
  if (route.space !== 'workspace') {
    return null;
  }
  switch (route.page) {
    case 'home':
      return <HomePage />;
    case 'conversations':
      return <ConversationWorkspacePage />;
    case 'tasks':
      return <MyTasksPage />;
    case 'task-detail':
      return <TaskDetailPage taskId={route.taskId} />;
    case 'approvals':
      return <ApprovalsPage />;
    case 'deliverables':
      return <DeliverablesPage />;
    case 'settings':
      return <SettingsPage />;
  }
}

export function AppRoutes() {
  const { route } = useRouter();
  return route.space === 'ops' ? <OpsRouteContent /> : <WorkspaceRouteContent />;
}
