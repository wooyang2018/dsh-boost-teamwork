// Local user-message builder: no dependency on the host package name so the plugin
// loads from a profile-installed package (bundled host packages are not importable
// from a profile plugin's node_modules).
import { randomUUID } from 'node:crypto';

export function createUserMessage({ content, source = { kind: 'user' } }) {
  return {
    id: `bt-${randomUUID()}`,
    role: 'user',
    content,
    source,
  };
}
