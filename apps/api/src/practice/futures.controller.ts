import { Body, Controller, Get, HttpCode, Param, Post, Put, Query, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import {
  type AutoDecision,
  AutoDecisionsQuerySchema,
  AutoSwitchOnRequestSchema,
  CloseFuturesPositionRequestSchema,
  type FuturesAccountView,
  type FuturesPosition,
  FuturesPositionsQuerySchema,
  FuturesResetRequestSchema,
  FuturesVenueQuerySchema,
  type Page,
  PlaceFuturesOrderRequestSchema,
  type PracticeFill,
  PracticeFillsQuerySchema,
  type PracticeOrder,
  PracticeOrdersQuerySchema,
  type PracticeStrategy,
  type UpdateAutoRulesRequest,
  UpdateAutoRulesRequestSchema,
} from '@cip/contracts';
import { Access, type ApiRequest, clientIp, userAgent } from '../common/access.js';
import { ZodPipe } from '../common/zod.pipe.js';
import { AutomaticService } from './automatic.service.js';
import { FuturesService } from './futures.service.js';
import { PracticeRepository } from './practice.repository.js';
import { PracticeService, type RequestMeta } from './practice.service.js';

const IdPipe = new ZodPipe(z.uuid());

const meta = (req: ApiRequest): RequestMeta => ({ ip: clientIp(req), userAgent: userAgent(req) });

/**
 * Simulated futures (API contracts §3 "Simulated futures", REQUIREMENTS §11 revision 9, ADR 029):
 * long and short positions with 1×–5× leverage on the signed-in user's own futures practice
 * account, filled from the live spot market. Every role has one; nobody, admins included, reaches
 * another user's. Nothing here reaches a venue.
 */
@Controller('practice/futures')
@Access('practice.own')
export class PracticeFuturesController {
  constructor(
    private readonly futures: FuturesService,
    private readonly practice: PracticeService,
    private readonly repo: PracticeRepository,
  ) {}

  /** The futures account on the venue (Binance unless said), opened on first use, and its figures. */
  @Get('account')
  account(
    @Query(new ZodPipe(FuturesVenueQuerySchema)) q: z.infer<typeof FuturesVenueQuerySchema>,
    @Req() req: ApiRequest,
  ): Promise<FuturesAccountView> {
    return this.repo.futuresAccount(req.user!.id, q.venue);
  }

  /** 200 with the account at its starting balance, or 202 while the broker has not applied it yet. */
  @Post('account/reset')
  @HttpCode(200)
  async reset(
    @Body(new ZodPipe(FuturesResetRequestSchema)) body: z.infer<typeof FuturesResetRequestSchema>,
    @Req() req: ApiRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<FuturesAccountView> {
    const { account, settled } = await this.futures.reset(req.user!, body.venue, meta(req));
    if (!settled) res.status(202);
    return account;
  }

  /** Open positions valued at the last price (by default), or closed and liquidated ones, newest first. */
  @Get('positions')
  positions(
    @Query(new ZodPipe(FuturesPositionsQuerySchema)) q: z.infer<typeof FuturesPositionsQuerySchema>,
    @Req() req: ApiRequest,
  ): Promise<Page<FuturesPosition>> {
    return this.repo.futuresPositions(req.user!.id, q);
  }

  /**
   * A reduce-only order for all or part of an open position: 201 with it; 200 with the original for
   * a retried submission; 404 for anyone else's position; 409 once it has closed; 422 when refused.
   */
  @Post('positions/:id/close')
  @HttpCode(201)
  async close(
    @Param('id', IdPipe) id: string,
    @Body(new ZodPipe(CloseFuturesPositionRequestSchema))
    body: z.infer<typeof CloseFuturesPositionRequestSchema>,
    @Req() req: ApiRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<PracticeOrder> {
    const { order, created } = await this.futures.close(req.user!, id, body, meta(req));
    if (!created) res.status(200);
    return order;
  }

  @Get('orders')
  orders(
    @Query(new ZodPipe(PracticeOrdersQuerySchema)) q: z.infer<typeof PracticeOrdersQuerySchema>,
    @Req() req: ApiRequest,
  ): Promise<Page<PracticeOrder>> {
    return this.repo.orders(req.user!.id, q, 'futures');
  }

  /**
   * An order that opens or adds to a long or a short: 201 with it; 200 with the original for a
   * retried submission; 422 when refused.
   */
  @Post('orders')
  @HttpCode(201)
  async place(
    @Body(new ZodPipe(PlaceFuturesOrderRequestSchema)) body: z.infer<typeof PlaceFuturesOrderRequestSchema>,
    @Req() req: ApiRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<PracticeOrder> {
    const { order, created } = await this.futures.place(req.user!, body, meta(req));
    if (!created) res.status(200);
    return order;
  }

  /** 200 with the cancelled order, or 202 with it as it is while the broker has not applied it yet. */
  @Post('orders/:id/cancel')
  @HttpCode(200)
  async cancel(
    @Param('id', IdPipe) id: string,
    @Req() req: ApiRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<PracticeOrder> {
    const { order, settled } = await this.practice.cancel(req.user!, id, meta(req), 'futures');
    if (!settled) res.status(202);
    return order;
  }

  @Get('fills')
  fills(
    @Query(new ZodPipe(PracticeFillsQuerySchema)) q: z.infer<typeof PracticeFillsQuerySchema>,
    @Req() req: ApiRequest,
  ): Promise<Page<PracticeFill>> {
    return this.repo.fills(req.user!.id, q, 'futures');
  }
}

/**
 * Automatic futures trading (ADR 029): the caller's own futures rules (with the directions and the
 * leverage), switch, stop button, "Close all" and decision log, as `/practice/automatic` is for spot.
 * Nothing here reaches a venue: the broker places the orders on the futures practice account.
 */
@Controller('practice/automatic/futures')
@Access('practice.own')
export class PracticeAutomaticFuturesController {
  constructor(private readonly automatic: AutomaticService) {}

  @Get()
  get(@Req() req: ApiRequest): Promise<PracticeStrategy> {
    return this.automatic.get(req.user!.id, 'futures');
  }

  /** 200 with the saved rules; 409 when they changed since they were read. */
  @Put()
  update(
    @Body(new ZodPipe(UpdateAutoRulesRequestSchema)) body: UpdateAutoRulesRequest,
    @Req() req: ApiRequest,
  ): Promise<PracticeStrategy> {
    return this.automatic.update(req.user!, body, meta(req), 'futures');
  }

  /** Switches it on, confirming the rules at `version`; 409 when they changed since. */
  @Post('on')
  @HttpCode(200)
  on(
    @Body(new ZodPipe(AutoSwitchOnRequestSchema)) body: z.infer<typeof AutoSwitchOnRequestSchema>,
    @Req() req: ApiRequest,
  ): Promise<PracticeStrategy> {
    return this.automatic.switchOn(req.user!, body.version, meta(req), 'futures');
  }

  @Post('off')
  @HttpCode(200)
  off(@Req() req: ApiRequest): Promise<PracticeStrategy> {
    return this.automatic.switchOff(req.user!, meta(req), 'futures');
  }

  /**
   * Switches it off and has the broker cancel its entries not yet filled (open positions keep their
   * stops and targets): 200 once they are cancelled, or 202 while the broker has not applied it yet.
   */
  @Post('stop')
  @HttpCode(200)
  async stop(@Req() req: ApiRequest, @Res({ passthrough: true }) res: Response): Promise<PracticeStrategy> {
    const { strategy, settled } = await this.automatic.stop(req.user!, meta(req), 'futures');
    if (!settled) res.status(202);
    return strategy;
  }

  /**
   * "Close all": the broker closes its open positions at market and cancels its working orders.
   * 200 once the broker has done so, or 202 while it has not yet.
   */
  @Post('close-all')
  @HttpCode(200)
  async closeAll(
    @Req() req: ApiRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<PracticeStrategy> {
    const { strategy, settled } = await this.automatic.closeAll(req.user!, meta(req));
    if (!settled) res.status(202);
    return strategy;
  }

  @Get('decisions')
  decisions(
    @Query(new ZodPipe(AutoDecisionsQuerySchema)) q: z.infer<typeof AutoDecisionsQuerySchema>,
    @Req() req: ApiRequest,
  ): Promise<Page<AutoDecision>> {
    return this.automatic.decisions(req.user!.id, q, 'futures');
  }
}
