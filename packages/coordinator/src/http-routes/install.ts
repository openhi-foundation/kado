import type { RouteRegistry } from "./registry";
import { notesRoutes } from "./memory/notes";
import { deviceRoutes } from "./access/device";
import { installationRoutes } from "./installation";
import { githubTokenRoutes } from "./worker/github-token";
import { claimRoutes } from "./worker/claim";
import { assignmentRoutes, artifactRoutes } from "./worker/assignment";
import { workerRoutes, workerIdentityRoutes } from "./worker/worker";
import { taskRoutes, workerAdminRoutes } from "./admin/task";
import { poolRoutes, poolSettingsRoutes } from "./admin/pool";
import { repositoryRoutes, localRunRoutes } from "./admin/repository";
import { roleRoutes, roleWriteRoutes } from "./org/role";
import { orgConfigRoutes, workflowRoutes } from "./org/config";
import { orgSettingsRoutes } from "./org/settings";
import { migrationRoutes } from "./org/migration";
import { engineAdminRoutes } from "./engine/admin";
import { engineRoutes } from "./engine/engine";
import { connectionRoutes } from "./org/connection";
import { disconnectRoutes } from "./org/disconnect";
import { orgPolicyRoutes } from "./org/policy";
import { catalogRoutes } from "./admin/catalog";
import { slackRoutes, channelRoutes } from "./admin/slack";
import { assistantRoutes } from "./worker/assistant";
import { memoryRoutes } from "./memory/memory";
import { secretRoutes } from "./org/secret";
import { skillRoutes, adminSkillRoutes } from "./access/skill";
import { chatRoutes } from "./access/chat";
import { mcpRoutes } from "./access/mcp";
import { joinRoutes } from "./access/join";
import { ingressRoutes } from "./ingress";

const installers = [
  installationRoutes,
  claimRoutes,
  assignmentRoutes,
  artifactRoutes,
  workerRoutes,
  workerIdentityRoutes,
  taskRoutes,
  workerAdminRoutes,
  poolRoutes,
  poolSettingsRoutes,
  repositoryRoutes,
  localRunRoutes,
  roleRoutes,
  roleWriteRoutes,
  orgConfigRoutes,
  workflowRoutes,
  orgSettingsRoutes,
  migrationRoutes,
  engineAdminRoutes,
  engineRoutes,
  connectionRoutes,
  disconnectRoutes,
  orgPolicyRoutes,
  catalogRoutes,
  slackRoutes,
  channelRoutes,
  assistantRoutes,
  githubTokenRoutes,
  notesRoutes,
  memoryRoutes,
  secretRoutes,
  deviceRoutes,
  skillRoutes,
  adminSkillRoutes,
  chatRoutes,
  mcpRoutes,
  joinRoutes,
  ingressRoutes,
];

export function installRoutes(routes: RouteRegistry) {
  for (const install of installers) {
    install(routes);
  }
}
