import { minutes } from '@/state/session';

export default function Beacon() {
  return { testID: 'start', label: `${minutes(0)} min` };
}
