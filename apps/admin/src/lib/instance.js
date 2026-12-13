import { createContext, useContext } from 'react';

// The instance's name (Settings → Instance Name), from /setup/status. Shown in
// the tab, the top bar, the sign-in page and on approval pages, so someone who
// runs more than one instance can see which one they are on.
export const DEFAULT_INSTANCE_NAME = 'Astrodock';
export const InstanceNameContext = createContext(DEFAULT_INSTANCE_NAME);
export const useInstanceName = () => useContext(InstanceNameContext) || DEFAULT_INSTANCE_NAME;

export function tabTitle(name) {
  return name && name !== DEFAULT_INSTANCE_NAME ? `${name} · Astrodock` : 'Astrodock';
}
