import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';

// A push subscription belongs to one browser on one origin. Enrolling a device
// means: permission from the user, a subscription from that browser's push
// service, and the resulting keys stored on the server.
//
// 'unavailable' covers the case that catches people out: browsers only expose
// the service worker on a secure origin, so the dashboard reached over plain
// http at an IP address cannot register for notifications at all.
export type PushState = 'unavailable' | 'insecure' | 'blocked' | 'off' | 'on' | 'working';

// The VAPID key travels as base64url; the subscribe call wants raw bytes.
function keyToBytes(base64url: string): ArrayBuffer {
  const padded = base64url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (base64url.length % 4)) % 4);
  const raw = atob(padded);
  const buffer = new ArrayBuffer(raw.length);
  const out = new Uint8Array(buffer);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return buffer;
}

export function usePushNotifications() {
  const [state, setState] = useState<PushState>('unavailable');
  const [detail, setDetail] = useState<string>('');

  const refresh = useCallback(async () => {
    if (typeof window === 'undefined') return;
    if (!window.isSecureContext || !('serviceWorker' in navigator)) {
      setState('insecure');
      setDetail('Notifications need the https address, not the plain IP one.');
      return;
    }
    if (!('PushManager' in window) || typeof Notification === 'undefined') {
      setState('unavailable');
      setDetail('This browser cannot show push notifications.');
      return;
    }
    if (Notification.permission === 'denied') {
      setState('blocked');
      setDetail('Notifications are blocked for this site in the browser settings.');
      return;
    }
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      setState(sub ? 'on' : 'off');
      setDetail(sub ? 'This device will be notified.' : 'This device is not receiving notifications.');
    } catch {
      setState('off');
      setDetail('');
    }
  }, []);

  useEffect(() => { refresh(); }, [refresh]);

  const enable = useCallback(async () => {
    setState('working');
    try {
      const { publicKey, enabled } = await api.getVapidKey();
      if (!enabled || !publicKey) throw new Error('the server has no VAPID keys configured');
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') {
        setState(permission === 'denied' ? 'blocked' : 'off');
        setDetail(permission === 'denied' ? 'Notifications are blocked for this site.' : 'Permission was dismissed.');
        return false;
      }
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: keyToBytes(publicKey),
      });
      await api.subscribePush(sub.toJSON() as PushSubscriptionJSON);
      setState('on');
      setDetail('This device will be notified.');
      return true;
    } catch (err) {
      setState('off');
      setDetail(err instanceof Error ? err.message : String(err));
      return false;
    }
  }, []);

  const disable = useCallback(async () => {
    setState('working');
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub) {
        await api.unsubscribePush(sub.endpoint).catch(() => {});
        await sub.unsubscribe();
      }
      setState('off');
      setDetail('This device is not receiving notifications.');
      return true;
    } catch (err) {
      setDetail(err instanceof Error ? err.message : String(err));
      await refresh();
      return false;
    }
  }, [refresh]);

  return { state, detail, enable, disable, refresh };
}
