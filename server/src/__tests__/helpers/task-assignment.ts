import { principalPermissionGrants, type Db } from "@paperclipai/db";

// Direct inserts bypass the grants created by the agent lifecycle. Opt in only
// the actor whose assignment needs to reach the policy under test.
export async function grantTaskAssignment(db: Db, companyId: string, agentId: string) {
  await db.insert(principalPermissionGrants).values({
    companyId,
    principalType: "agent",
    principalId: agentId,
    permissionKey: "tasks:assign",
  });
}
