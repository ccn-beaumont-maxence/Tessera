import { component, type Entity, event, type Vec3, vec3 } from '@tessera/core';

export type BodyType = 'dynamic' | 'fixed' | 'kinematic';
export type Shape = 'box' | 'sphere' | 'capsule';

/**
 * Simulated body. Same fields in 2D and 3D: in 2D, z is ignored and spin is `angularVelocity.z`.
 * Velocities are read back after each step, so writing `velocity` steers the body.
 * Kinematic bodies move by `velocity`/`angularVelocity` or by editing their Transform, and carry/push
 * dynamic ones; their velocities are not read back.
 */
export const RigidBody = component('RigidBody', () => ({
  type: 'dynamic' as BodyType,
  velocity: vec3(),
  angularVelocity: vec3(),
  gravityScale: 1,
  linearDamping: 0,
  lockRotation: false,
}));

/**
 * Collision shape centered on the entity. `size` is the full extent in meters, times the
 * Transform scale: box = width/height/depth, sphere (circle in 2D) = diameter in x,
 * capsule = diameter x, height y. Without a RigidBody the collider is fixed. Sensors report
 * overlaps but do not collide. `layer` names its layer (up to 16 per world; tilemaps and
 * terrains are on `default`); `mask` lists the layers it collides with, space-separated
 * (empty = all). Two colliders touch only if each one's mask includes the other's layer.
 */
export const Collider = component('Collider', () => ({
  shape: 'box' as Shape,
  size: vec3(1, 1, 1),
  sensor: false,
  friction: 0.5,
  restitution: 0,
  density: 1,
  layer: 'default',
  mask: '',
}));

/**
 * Contact or sensor overlap that started or ended during the previous frame. `normal` is b's
 * surface normal at the contact, pointing toward a (zero for sensors and ended contacts).
 * Event objects are reused after that frame: copy the fields to keep them.
 */
export const Collision = event<{
  a: Entity;
  b: Entity;
  started: boolean;
  sensor: boolean;
  normal: Vec3;
}>('Collision');
