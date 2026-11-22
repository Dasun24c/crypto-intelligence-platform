import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import {
  CreateTestnetKeyRequestSchema,
  type Page,
  PlaceTestnetOrderRequestSchema,
  RegisterTestnetApiKeyRequestSchema,
  type TestnetAccount,
  type TestnetBook,
  type TestnetFill,
  TestnetFillsQuerySchema,
  type TestnetKey,
  type TestnetKillSwitch,
  TestnetKillSwitchRequestSchema,
  type TestnetOrder,
  TestnetOrdersQuerySchema,
  type TestnetOverview,
  type TestnetPair,
  type TestnetSettings,
  TestnetSettingsSchema,
} from '@cip/contracts';
import type { Kysely } from 'kysely';
import type { Database } from '@cip/db';
import { AuditService } from '../audit/audit.service.js';
import { Access, type ApiRequest, clientIp, userAgent } from '../common/access.js';
import { ProblemError } from '../common/problem.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { CLOCK, type Clock, DB } from '../tokens.js';
import { TESTNET_SETTINGS_KEY, TestnetRepository } from './testnet.repository.js';
import { type RequestMeta, TestnetService } from './testnet.service.js';

const IdPipe = new ZodPipe(z.uuid());
const SymbolPipe = new ZodPipe(z.string().regex(/^[A-Z0-9]{5,20}$/));
const meta = (req: ApiRequest): RequestMeta => ({ ip: clientIp(req), userAgent: userAgent(req) });

/**
 * Orders on Binance's Spot Test Network (API contracts §3 "Test network", REQUIREMENTS §11 revision 7,
 * ADR 027): the caller's own key, orders, fills and balances. Every role has it, on their own
 * test-network account only. The private key and the API key are never returned; the api never
 * contacts the venue itself: the broker does, and only the test network.
 */
@Controller('testnet')
@Access('practice.own')
export class TestnetController {
  constructor(
    private readonly testnet: TestnetService,
    private readonly repo: TestnetRepository,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** The venue's state, the user's key and connection, the kill switch and the limits. */
  @Get()
  overview(@Req() req: ApiRequest): Promise<TestnetOverview> {
    return this.testnet.overview(req.user!.id);
  }

  /** 201 with the new key pair's public half; 200 with the existing one. */
  @Post('key')
  @HttpCode(201)
  async createKey(
    @Body(new ZodPipe(CreateTestnetKeyRequestSchema)) body: z.infer<typeof CreateTestnetKeyRequestSchema>,
    @Req() req: ApiRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<TestnetKey> {
    const { key, created } = await this.testnet.createKey(req.user!, body.replace, meta(req));
    if (!created) res.status(200);
    return key;
  }

  /** 200 once the broker signed in with it (verified or refused), or 202 while it has not yet. */
  @Put('key/api-key')
  @HttpCode(200)
  async registerApiKey(
    @Body(new ZodPipe(RegisterTestnetApiKeyRequestSchema))
    body: z.infer<typeof RegisterTestnetApiKeyRequestSchema>,
    @Req() req: ApiRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<TestnetKey> {
    const { key, settled } = await this.testnet.registerApiKey(req.user!, body.apiKey, meta(req));
    if (!settled) res.status(202);
    return key;
  }

  @Delete('key')
  @HttpCode(204)
  async deleteKey(@Req() req: ApiRequest): Promise<void> {
    await this.testnet.deleteKey(req.user!, meta(req));
  }

  /** The test network's pairs and their order rules, as the venue lists them. */
  @Get('pairs')
  pairs(): Promise<TestnetPair[]> {
    return this.repo.pairs();
  }

  /** A pair's book on the test network: its own prices, not the live exchange's. */
  @Get('book/:symbol')
  async book(@Param('symbol', SymbolPipe) symbol: string): Promise<TestnetBook> {
    const book = await this.repo.book(symbol);
    if (!book) throw new ProblemError('NOT_FOUND', 'No test-network price for this pair right now.');
    return book;
  }

  @Get('account')
  account(@Req() req: ApiRequest): Promise<TestnetAccount> {
    return this.repo.account(req.user!.id, this.clock());
  }

  /** Asks the broker to reconcile the user's orders and balances with the venue now. */
  @Post('sync')
  @HttpCode(202)
  async sync(@Req() req: ApiRequest): Promise<void> {
    await this.testnet.sync(req.user!);
  }

  @Get('orders')
  orders(
    @Query(new ZodPipe(TestnetOrdersQuerySchema)) q: z.infer<typeof TestnetOrdersQuerySchema>,
    @Req() req: ApiRequest,
  ): Promise<Page<TestnetOrder>> {
    return this.repo.orders(req.user!.id, q);
  }

  /** 201 with the new order; 200 with the original for a retried submission; 422 when refused. */
  @Post('orders')
  @HttpCode(201)
  async place(
    @Body(new ZodPipe(PlaceTestnetOrderRequestSchema)) body: z.infer<typeof PlaceTestnetOrderRequestSchema>,
    @Req() req: ApiRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<TestnetOrder> {
    const { order, created } = await this.testnet.place(req.user!, body, meta(req));
    if (!created) res.status(200);
    return order;
  }

  @Get('orders/:id')
  order(@Param('id', IdPipe) id: string, @Req() req: ApiRequest): Promise<TestnetOrder> {
    return this.repo.orderOrThrow(req.user!.id, id);
  }

  @Post('orders/:id/cancel')
  @HttpCode(200)
  async cancel(
    @Param('id', IdPipe) id: string,
    @Req() req: ApiRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<TestnetOrder> {
    const { order, settled } = await this.testnet.cancel(req.user!, id, meta(req));
    if (!settled) res.status(202);
    return order;
  }

  /** Compares the order with the venue's own record of it (criterion 15.1). */
  @Post('orders/:id/check')
  @HttpCode(200)
  async check(
    @Param('id', IdPipe) id: string,
    @Req() req: ApiRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<TestnetOrder> {
    const { order, settled } = await this.testnet.check(req.user!, id, meta(req));
    if (!settled) res.status(202);
    return order;
  }

  @Get('fills')
  fills(
    @Query(new ZodPipe(TestnetFillsQuerySchema)) q: z.infer<typeof TestnetFillsQuerySchema>,
    @Req() req: ApiRequest,
  ): Promise<Page<TestnetFill>> {
    return this.repo.fills(req.user!.id, q);
  }
}

/** The test network's limits (TRD-16): applied to the next order checked. Audited. */
@Controller('admin/settings/testnet')
@Access('settings.manage')
export class AdminTestnetSettingsController {
  constructor(
    private readonly repo: TestnetRepository,
    private readonly audit: AuditService,
    @Inject(DB) private readonly db: Kysely<Database>,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  @Get()
  get(): Promise<TestnetSettings> {
    return this.repo.settings();
  }

  @Put()
  async put(
    @Body(new ZodPipe(TestnetSettingsSchema)) body: TestnetSettings,
    @Req() req: ApiRequest,
  ): Promise<TestnetSettings> {
    const before = await this.repo.settings();
    await this.db.transaction().execute(async (trx) => {
      await this.repo.saveSettings(trx, body, req.user!.id, new Date(this.clock()));
      await this.audit.record(
        {
          actorType: 'user',
          actorUserId: req.user!.id,
          action: 'settings.updated',
          targetType: 'setting',
          targetId: TESTNET_SETTINGS_KEY,
          ip: clientIp(req),
          userAgent: userAgent(req),
          details: { before, after: body },
        },
        trx,
      );
    });
    return body;
  }
}

/**
 * The kill switch (TRD-16, criterion 15.5): on cancels every open test-network order, everyone's, and
 * blocks new ones until it is switched off. Audited.
 */
@Controller('admin/testnet/kill-switch')
@Access('settings.manage')
export class AdminTestnetKillSwitchController {
  constructor(
    private readonly testnet: TestnetService,
    private readonly repo: TestnetRepository,
  ) {}

  @Get()
  get(): Promise<TestnetKillSwitch> {
    return this.repo.killSwitch();
  }

  @Post()
  @HttpCode(200)
  set(
    @Body(new ZodPipe(TestnetKillSwitchRequestSchema)) body: z.infer<typeof TestnetKillSwitchRequestSchema>,
    @Req() req: ApiRequest,
  ): Promise<TestnetKillSwitch> {
    return this.testnet.setKillSwitch(req.user!, body.on, meta(req));
  }
}
