export const factoryLabelRolesPath = ".github/factory-label-roles.json";

// Defaults and applicability belong to the installed factory workflow rules.
// Keep omitted overrides absent so explicit disablement survives resolution.
export function parseFactoryLabelRoles(text) {
  const policy = JSON.parse(text);
  if (!policy || typeof policy !== "object" || Array.isArray(policy))
    throw new Error("expected an object");
  if (policy.version !== 1) throw new Error("version must be 1");
  for (const [role, value] of Object.entries(policy)) {
    if (role === "version") continue;
    if (!["repositoryHold", "releaseHold", "modelLabelPrefix"].includes(role))
      throw new Error(`unknown field: ${role}`);
    if (
      value !== false &&
      (typeof value !== "string" || !value || value !== value.trim())
    )
      throw new Error(`${role} must be false or a nonempty, trimmed string`);
  }
  return policy;
}
