import { useEffect } from 'react';

// The server swaps in APP_NAME here (server/lib/appName.ts), so a staging instance's tabs say so.
const SITE_NAME =
  document.querySelector<HTMLMetaElement>('meta[name="application-name"]')?.content || 'GIGBOY';

/** Sets the browser tab title for the current page; restores the previous title on unmount. */
export function useDocumentTitle(title: string | null | undefined) {
  useEffect(() => {
    const previousTitle = document.title;
    document.title = title ? `${title} — ${SITE_NAME}` : `${SITE_NAME} — Your songs. Your stage.`;
    return () => {
      document.title = previousTitle;
    };
  }, [title]);
}
