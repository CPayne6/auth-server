import { Body, Controller, Get, Inject, Param, Patch, Post } from '@nestjs/common';
import { z } from 'zod';
import { Payne0Store } from './db/index.js';

const uri = z.string().max(2048).refine(value => {
  const u = URL.parse(value);
  return u?.protocol === 'https:' && !u.username && !u.password && !/[\s\\*#]/.test(value) && (value === u.href || value === u.origin);
});
const application = z.strictObject({
  name: z.string(), clientId: z.string(), redirectUris: z.array(uri).min(1).max(24),
  resource: uri.refine(value => !value.includes('?')),
});
const permission = z.strictObject({ name: z.string(), description: z.string().optional() });
const role = permission.extend({ permissionIds: z.array(z.uuid()).optional() });
const nonempty = (obj: object) => Object.keys(obj).length > 0;

@Controller('admin/api/apps')
export class AdminController {
  constructor(@Inject(Payne0Store) private readonly store: Payne0Store) {}

  @Get()
  async apps() { return { items: await this.store.listApps() }; }

  @Post()
  createApp(@Body() body: unknown) { return this.store.createApp(application.parse(body)); }

  @Patch(':id')
  updateApp(@Param('id') id: string, @Body() body: unknown) {
    return this.store.updateApp(id, application.partial().refine(nonempty).parse(body));
  }

  @Get(':app/permissions')
  async permissions(@Param('app') app: string) { return { items: await this.store.listPermissions(app) }; }

  @Post(':app/permissions')
  createPermission(@Param('app') app: string, @Body() body: unknown) {
    return this.store.createPermission(app, permission.parse(body));
  }

  @Patch(':app/permissions/:id')
  updatePermission(@Param('app') app: string, @Param('id') id: string, @Body() body: unknown) {
    return this.store.updatePermission(app, id, permission.partial().refine(nonempty).parse(body));
  }

  @Get(':app/roles')
  async roles(@Param('app') app: string) { return { items: await this.store.listRoles(app) }; }

  @Post(':app/roles')
  createRole(@Param('app') app: string, @Body() body: unknown) {
    return this.store.createRole(app, role.parse(body));
  }

  @Patch(':app/roles/:id')
  updateRole(@Param('app') app: string, @Param('id') id: string, @Body() body: unknown) {
    return this.store.updateRole(app, id, role.partial().refine(nonempty).parse(body));
  }
}
