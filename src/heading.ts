// Compass heading on the location dot: a beam showing where the top of the
// phone points. Uses the device's orientation sensors (no signal needed).
import type maplibregl from 'maplibre-gl';

// Compass heading (degrees clockwise from north) from device orientation angles.
//
// Held flat or tilted like you'd read a map: the direction the TOP EDGE of the
// phone points. Held upright (like taking a photo), the top edge points at the
// sky, so use the direction the back of the phone faces instead (the formula
// from the W3C DeviceOrientation spec).
export function compassHeading(alpha: number, beta: number, gamma: number): number {
  const d = Math.PI / 180;
  const x = beta * d, y = gamma * d, z = alpha * d;
  const cX = Math.cos(x), cY = Math.cos(y), cZ = Math.cos(z);
  const sX = Math.sin(x), sY = Math.sin(y), sZ = Math.sin(z);
  let east: number, north: number;
  if (Math.abs(beta) < 65 || Math.abs(beta) > 115) {
    // top edge (device Y axis) projected on the ground
    east = -cX * sZ;
    north = cX * cZ;
  } else {
    // back of the phone (device -Z axis) projected on the ground
    east = -cZ * sY - sZ * sX * cY;
    north = -sZ * sY + cZ * sX * cY;
  }
  return ((Math.atan2(east, north) / d) + 360) % 360;
}

export function startHeading(map: maplibregl.Map) {
  let heading: number | null = null; // smoothed
  let lastEvent = 0;
  let cone: HTMLElement | null = null;
  let frame = 0;

  const draw = () => {
    frame = 0;
    const dot = map.getContainer().querySelector<HTMLElement>('.maplibregl-user-location-dot');
    if (!dot) return;
    if (!cone || cone.parentElement !== dot) {
      cone = document.createElement('div');
      cone.className = 'heading-cone';
      // arrowhead just outside the dot, pointing away from it
      cone.innerHTML = '<svg viewBox="0 0 26 38" width="26" height="38"><path d="M13 2 23.5 21 13 16 2.5 21Z" fill="#1f6feb" stroke="#fff" stroke-width="2.2" stroke-linejoin="round"/></svg>';
      dot.appendChild(cone);
    }
    const fresh = heading != null && Date.now() - lastEvent < 4000;
    cone.style.opacity = fresh ? '1' : '0';
    if (fresh) cone.style.transform = `translate(-50%, -100%) rotate(${heading! - map.getBearing()}deg)`;
  };
  const schedule = () => { if (!frame) frame = requestAnimationFrame(draw); };

  const onOrient = (e: DeviceOrientationEvent) => {
    let h: number | null = null;
    const ios = (e as any).webkitCompassHeading;
    if (typeof ios === 'number' && !Number.isNaN(ios)) h = ios; // iOS gives the heading directly
    else if (e.alpha != null && e.beta != null && e.gamma != null && (e.absolute || e.type === 'deviceorientationabsolute'))
      h = compassHeading(e.alpha, e.beta, e.gamma);
    if (h == null) return;
    h = (h + (screen.orientation?.angle ?? 0) + 360) % 360; // phone held sideways
    lastEvent = Date.now();
    if (heading == null) heading = h;
    else {
      // low-pass on the circle so the beam is steady, not jittery
      const diff = ((h - heading + 540) % 360) - 180;
      heading = (heading + diff * 0.25 + 360) % 360;
    }
    schedule();
  };

  let listening = false;
  const listen = () => {
    if (listening) return;
    listening = true;
    // Chrome/Android: "absolute" events are compass-referenced. iOS: plain events carry webkitCompassHeading.
    addEventListener('deviceorientationabsolute' as any, onOrient as any);
    addEventListener('deviceorientation', onOrient);
  };

  const DOE = (window as any).DeviceOrientationEvent;
  if (!DOE) return;
  listen(); // where no permission is needed, events simply start arriving
  // Some browsers (iOS always, newer Chrome) want permission, asked from a tap:
  // use taps on the locate button. The button is created late, so delegate.
  if (typeof DOE.requestPermission === 'function') {
    map.getContainer().addEventListener('click', (e) => {
      if (!(e.target as HTMLElement).closest?.('.maplibregl-ctrl-geolocate')) return;
      DOE.requestPermission().catch(() => {});
    });
  }

  map.on('rotate', schedule);
  map.on('move', schedule); // the dot element can be re-created; keep the beam attached
  setInterval(schedule, 2000); // fade out if the sensor goes quiet
}
