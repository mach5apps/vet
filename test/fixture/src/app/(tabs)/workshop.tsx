import { items } from '../../state/items';

export default function Workshop() {
  return items.map((item) => ({ testID: `buy-${item.id}` }));
}
