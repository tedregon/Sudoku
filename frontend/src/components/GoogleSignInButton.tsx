import { useEffect, useRef, useState } from 'react';

interface GoogleSignInButtonProps {
  clientId: string | null;
  onSuccess: (credential: string) => Promise<void>;
}

export function GoogleSignInButton({ clientId, onSuccess }: GoogleSignInButtonProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const onSuccessRef = useRef(onSuccess);
  onSuccessRef.current = onSuccess;
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!clientId || !hostRef.current) return;
    const host = hostRef.current;
    let cancelled = false;

    const render = () => {
      if (cancelled || !window.google || !host) return;
      host.replaceChildren();
      window.google.accounts.id.initialize({
        client_id: clientId,
        callback: (response) => {
          setError(null);
          onSuccessRef.current(response.credential).catch((err: unknown) => {
            setError(err instanceof Error ? err.message : 'Google sign-in failed.');
          });
        },
      });
      const width = Math.max(200, Math.min(320, host.clientWidth || 320));
      window.google.accounts.id.renderButton(host, {
        theme: 'outline',
        size: 'large',
        text: 'signin_with',
        width,
      });
    };

    if (window.google) {
      render();
      return () => {
        cancelled = true;
      };
    }

    const existing = document.querySelector<HTMLScriptElement>('script[data-google-identity]');
    const script = existing ?? document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.dataset.googleIdentity = 'true';
    script.addEventListener('load', render);
    if (!existing) document.body.appendChild(script);
    return () => {
      cancelled = true;
      script.removeEventListener('load', render);
    };
  }, [clientId]);

  if (!clientId) {
    return <p className="app__account-hint">Google sign-in is not configured.</p>;
  }

  return (
    <div className="app__google-sign-in">
      {error && <p className="account-modal__error" role="alert">{error}</p>}
      <div ref={hostRef} className="app__google-sign-in-button" />
    </div>
  );
}
