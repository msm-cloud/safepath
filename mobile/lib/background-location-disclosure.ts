import { createContext, useCallback, useContext } from 'react';

import { hasBackgroundLocationPermission } from '@/lib/location';

// Which feature is about to ask for "Allow all the time" location. The
// disclosure names the feature's purpose, so each caller says which it is.
export type BackgroundLocationPurpose =
  'liveSharing' | 'locationHistory' | 'guardianLocationHistory';

// Shows the disclosure and resolves true on Continue, false on Not now.
export type ShowBackgroundLocationDisclosure = (
  purpose: BackgroundLocationPurpose
) => Promise<boolean>;

export const BackgroundLocationDisclosureContext =
  createContext<ShowBackgroundLocationDisclosure | null>(null);

// Google Play requires an in-app disclosure, answered by the person, before
// the system prompt for background location. Call the returned function
// right before requesting location permission: it resolves true straight
// away when background access is already granted, otherwise only once the
// person taps Continue.
export function useBackgroundLocationDisclosure(): (
  purpose: BackgroundLocationPurpose
) => Promise<boolean> {
  const show = useContext(BackgroundLocationDisclosureContext);
  if (!show) {
    throw new Error(
      'useBackgroundLocationDisclosure must be used inside BackgroundLocationDisclosureProvider'
    );
  }

  return useCallback(
    async (purpose: BackgroundLocationPurpose) => {
      if (await hasBackgroundLocationPermission()) return true;
      return show(purpose);
    },
    [show]
  );
}
