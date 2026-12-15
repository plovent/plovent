/**
 * A project's library object: what people save, in one SQLite Durable Object
 * per project — insights, dashboards and their tiles, alerts and their
 * checks, annotations, notebooks and recording playlists — because writes
 * cross them in one transaction, as PostHog's do (API.md §5.28, §5.29): an
 * insight's soft delete hides its tiles and deletes its alerts, a
 * dashboard's may delete insights and its restore restores them,
 * duplication copies all three, a tile's move frees a hidden twin. Its alarm
 * is the alerts' schedule.
 *
 * The API checks what is written for its shape; this keeps it, and refuses
 * what only the stored state can refuse — a tile not on the dashboard, an
 * insight already on it — in PostHog's words where PostHog has them
 * (`products/dashboards/backend/api/dashboard.py`,
 * `products/product_analytics/backend/presentation/insight.py` at `6e7cc9f`).
 * A refused write leaves nothing behind: each runs in one transaction.
 */

import {
	type ActiveAlertDestination,
	type CheckBudget,
	type CheckError,
	type CheckOutcome,
	isAlertable,
	type LiveSeeding,
	scheduleZone,
} from "@plovent/alerts";
import { retryable } from "cloudflare:durable-objects";
import { DurableObject } from "cloudflare:workers";
import { objectSql } from "@plovent/schema";
import {
	type AgentCall,
	type AgentCallBreakdown,
	type AgentCallGroup,
	type AgentCallQuery,
	type AgentGapQuery,
	AgentRecord,
	type NewAgentGap,
	type StoredAgentCall,
	type StoredAgentGap,
	type ToldCalls,
} from "./agents.ts";
import type { AlertCheckParams } from "./alert-checks.ts";
import type { SubscriptionDeliveryParams } from "./subscription-deliveries.ts";
import {
	type DeliveryBegun,
	type DeliveryPageQuery,
	type DeliveryResult,
	type DeliveryStart,
	type DeliveryStarted,
	type NewSubscription,
	type StoredDelivery,
	SubscriptionBook,
	type SubscriptionChange,
	type SubscriptionFilter,
	type SubscriptionOutcome,
	type SubscriptionSettings,
	subscriptionSettingsOf,
	type SubscriptionView,
} from "./subscriptions.ts";
import {
	type AlertChange,
	type AlertCheckContext,
	AlertBook,
	type AlertEvent,
	type AlertFilter,
	type AlertOutcome,
	type AlertSettings,
	type AlertView,
	alertSettingsOf,
	type ChecksQuery,
	type NewAlert,
	type RecordedCheck,
} from "./alerts.ts";
import {
	type AnnotationChange,
	type AnnotationOutcome,
	type AnnotationQuery,
	Annotations,
	type NewAnnotation,
	type StoredAnnotation,
} from "./annotations.ts";
import {
	type LinkChange,
	type LinkChanged,
	type LinkOutcome,
	type LinkQuery,
	Links,
	type NewLink,
	type StoredLink,
} from "./links.ts";
import {
	type NewVisibilityPrompt,
	type StoredVisibilityPrompt,
	type VisibilityPromptChange,
	type VisibilityPromptOutcome,
	VisibilityPrompts,
} from "./visibility.ts";
import {
	Definitions,
	type EventDefinitionChange,
	type EventDefinitionOutcome,
	type PropertyDefinitionChange,
	type PropertyDefinitionOutcome,
	type PropertyOwner,
	type StoredEventDefinition,
	type StoredPropertyDefinition,
} from "./definitions.ts";
import {
	type EndpointChange,
	type EndpointChanged,
	type EndpointFilter,
	Endpoints,
	type EndpointView,
	type FailureQuery,
	type NewEndpoint,
	type RunRecord,
	type StoredEndpoint,
	type StoredEndpointVersion,
	type StoredFailure,
	type UsageQuery,
	type UsageRow,
} from "./endpoints.ts";
import {
	type NewNotebook,
	type NotebookAfter,
	type NotebookChange,
	type NotebookQuery,
	type NotebookRevision,
	Notebooks,
	type NotebookSummary,
	type StoredNotebook,
} from "./notebooks.ts";
import {
	type NewPlaylist,
	type Pin,
	type PinnedItem,
	type PlaylistAfter,
	type PlaylistChange,
	type PlaylistQuery,
	Playlists,
	type StoredPlaylist,
} from "./playlists.ts";
import {
	type NewSkill,
	type SkillFileInput,
	type SkillFileWrite,
	type SkillListQuery,
	type SkillPublish,
	Skills,
	type SkillVersionSummary,
	type SkillVersionView,
	type SkillWriter,
	type StoredSkill,
	type SkillFileManifest,
} from "./skills.ts";
import {
	type FetchedPrompt,
	type NewPrompt,
	type PromptListQuery,
	type PromptListRow,
	type PromptPublish,
	type PromptReferencedBy,
	Prompts,
	type PromptVersionSummary,
	type ReferenceProblem,
	type StoredPrompt,
	type StoredPromptLabel,
} from "./prompts.ts";
import { type Principal, Principals, type PrincipalsFound } from "./principals.ts";
import type { Outcome } from "./refusals.ts";
import {
	type ShareChange,
	type ShareChanged,
	Sharing,
	type ShareKind,
	type SharePasswordView,
	type ShareView,
	type StoredShare,
} from "./sharing.ts";
import {
	type CreationMode,
	type DashboardFilter,
	type DashboardSearchRow,
	DashboardsState,
	type Layouts,
	type StoredDashboard,
	type StoredText,
	type StoredTile,
	type TileDisplay,
} from "./dashboards.ts";
import {
	type InsightFilter,
	type InsightPageQuery,
	type InsightRecord,
	type InsightSearchRow,
	InsightsState,
	type StoredInsight,
} from "./insights.ts";
import { compact, type ReorderLayout, reorder, sortByLayout } from "./layouts.ts";
import {
	type LiveAlertChange,
	LiveAlertBook,
	type LiveAlertOutcome,
	type LiveAlertView,
	type LiveDrifted,
	type LiveHourTarget,
	type LiveMatched,
	type LiveNotice,
	LIVE_NOTICE_MESSAGE,
	type LiveNoticeQueue,
	type LiveReading,
	type LiveSeedContext,
	liveSettingsOf,
	type NewLiveAlert,
} from "./live.ts";
import { migrate } from "./migrations.ts";
import { savepoints, type Sql, type Transact } from "./sql.ts";

/** PostHog's `CharField(max_length=400)`: an insight's name, derived name and description. */
export const MAX_NAME_LENGTH = 400;

/** Why a write was refused: a status, the API's code, PostHog's words, and the field at fault. */
export interface Refusal {
	status: 400 | 404 | 409;
	code: string;
	detail: string;
	attr?: string;
}

/** Thrown inside a write's transaction, which then keeps nothing; answered as the refusal. */
class Refused extends Error {
	readonly refusal: Refusal;
	constructor(refusal: Refusal) {
		super(refusal.detail);
		this.refusal = refusal;
	}
}

const refuse = (status: Refusal["status"], code: string, detail: string, attr?: string): Refused =>
	new Refused({ status, code, detail, ...(attr === undefined ? {} : { attr }) });

const noDashboard = (id: number) =>
	refuse(404, "not_found", `there is no dashboard with the id ${id}`);
const noTile = (id: number) =>
	refuse(404, "not_found", `there is no tile with the id ${id} on this dashboard`);

/** A tile as a dashboard shows it: its place in reading order, and what it holds. */
export interface TileView {
	tile: StoredTile;
	/** Its index among the dashboard's tiles in reading order. */
	order: number;
	insight: StoredInsight | null;
	text: StoredText | null;
}

export interface DashboardView {
	dashboard: StoredDashboard;
	/** Its live tiles whose insight is not deleted, in reading order (`sortByLayout`). */
	tiles: TileView[];
}

export type InsightOutcome = { insight: StoredInsight } | { refused: Refusal };
export type DashboardOutcome = { dashboard: DashboardView } | { refused: Refusal };
export type TileOutcome = { tile: TileView } | { refused: Refusal };
export type Done = { done: true } | { refused: Refusal };

/** Who writes, and when. */
export interface Writer {
	/** The token's id, or `oauth:<id>`. */
	by: string;
	now: number;
	/** A limited credential's: what it makes is marked `agent_made` (API.md §5.45). */
	agent?: boolean;
}

export interface NewInsight extends Writer {
	name: string | null;
	derived_name: string | null;
	description: string | null;
	question: Record<string, unknown>;
	display: Record<string, unknown> | null;
	favorited: boolean;
	tags: string[];
	/** The actions its question names. */
	actions: number[];
}

export interface InsightChange extends Writer {
	name?: string | null;
	derived_name?: string | null;
	description?: string | null;
	question?: Record<string, unknown>;
	display?: Record<string, unknown> | null;
	favorited?: boolean;
	tags?: string[];
	deleted?: boolean;
	/** With `question`: the actions it names. */
	actions?: number[];
}

/** What changes the insight, and so moves `last_modified_at`: PostHog's `MATERIAL_INSIGHT_FIELDS`. */
const MATERIAL = ["name", "description", "question"] as const;

export interface InsightListQuery extends InsightFilter {
	/** On every one of these dashboards, with a live tile. */
	dashboards?: readonly number[];
}

export interface NewDashboard extends Writer {
	name: string | null;
	description: string;
	pinned: boolean;
	tags: string[];
	/** Checked; left out, a duplicate takes its source's, and a new one none. */
	filters?: Record<string, unknown>;
	/** PostHog's `use_dashboard`: a copy of this one's tiles. */
	use_dashboard?: number;
	/** With `use_dashboard`: its insights and texts copied too, not shared. */
	duplicate_tiles?: boolean;
}

/** A tile's display, changed: by its id, display fields and `deleted` only. */
export interface TileChange extends Partial<TileDisplay> {
	id: number;
	deleted?: boolean;
	/** Where it was sent, for a refusal to name: `tiles[0]`. */
	at: string;
}

export interface DashboardChange extends Writer {
	name?: string | null;
	description?: string;
	pinned?: boolean;
	tags?: string[];
	filters?: Record<string, unknown>;
	deleted?: boolean;
	/** With `deleted: true`: the insights whose only live tile was here deleted too. */
	delete_insights?: boolean;
	tiles?: TileChange[];
	/** Tiles copied onto this dashboard, each with its insight or text copied, at the layouts given. */
	duplicate_tiles?: Array<{ id: number; layouts: Layouts }>;
}

export interface NewInsightTile extends Writer, Partial<TileDisplay> {
	/** The insight, by id or short id. */
	insight: string;
}

export interface NewTextTile extends Writer {
	body: string;
	layouts?: Layouts;
	color?: string | null;
	show_description?: boolean | null;
	transparent_background?: boolean | null;
}

export interface TextTileChange extends Writer {
	tile_id: number;
	body?: string;
	layouts?: Layouts;
	color?: string | null;
}

/** The object's work, over its SQL: what the Durable Object and the tests run. */
export class Library {
	readonly insights: InsightsState;
	readonly dashboards: DashboardsState;
	/** Annotations, notebooks and recording playlists: each its own module's work (API.md §5.30 to §5.32). */
	readonly annotations: Annotations;
	readonly notebooks: Notebooks;
	readonly playlists: Playlists;
	/** Insight alerts and their checks (API.md §5.29). */
	readonly alerts: AlertBook;
	/** Live alerts, what they counted and what they told (API.md §5.29). */
	readonly live: LiveAlertBook;
	/** Endpoints, their versions, and what their runs leave (API.md §5.36). */
	readonly endpoints: Endpoints;
	/** The project's skills, their versions and files (API.md §5.44). */
	readonly skills: Skills;
	/** The project's prompts, their versions, labels and references (API.md §5.42). */
	readonly prompts: Prompts;
	/** What people wrote about events and properties (API.md §4.6). */
	readonly definitions: Definitions;
	/** Insight and dashboard subscriptions and their deliveries (API.md §5.40). */
	readonly subscriptions: SubscriptionBook;
	/** Insights' and dashboards' share links (API.md §5.47). */
	readonly sharing: Sharing;
	/** Agents' tool calls and the gaps they report (API.md §5.48). */
	readonly agents: AgentRecord;
	/** Who wrote here, by id and label (API.md §5.51). */
	readonly principals: Principals;
	/** Campaign links (API.md §5.71). */
	readonly links: Links;
	/** AI visibility's prompts (API.md §5.72). */
	readonly visibilityPrompts: VisibilityPrompts;
	private readonly transact: Transact;

	constructor(sql: Sql, options: { transact?: Transact; now?: number } = {}) {
		this.transact = options.transact ?? savepoints(sql);
		migrate(sql, this.transact, options.now ?? Date.now());
		this.insights = new InsightsState(sql);
		this.dashboards = new DashboardsState(sql);
		this.annotations = new Annotations(sql, this.transact, this.insights, this.dashboards);
		this.links = new Links(sql, this.transact);
		this.visibilityPrompts = new VisibilityPrompts(sql, this.transact);
		this.notebooks = new Notebooks(sql, this.transact);
		this.playlists = new Playlists(sql, this.transact);
		this.alerts = new AlertBook(sql, this.transact, this.insights);
		this.live = new LiveAlertBook(sql, this.transact);
		this.endpoints = new Endpoints(sql, this.transact, this.insights);
		this.skills = new Skills(sql, this.transact);
		this.prompts = new Prompts(sql, this.transact);
		this.definitions = new Definitions(sql, this.transact);
		this.subscriptions = new SubscriptionBook(sql, this.transact, this.insights, this.dashboards);
		this.sharing = new Sharing(sql, this.transact);
		this.agents = new AgentRecord(sql, this.transact);
		this.principals = new Principals(sql, this.transact);
	}

	/** A write as one transaction, a refusal answered rather than thrown. */
	private write<T>(work: () => T): T | { refused: Refusal } {
		try {
			return this.transact(work);
		} catch (error) {
			if (error instanceof Refused) return { refused: error.refusal };
			throw error;
		}
	}

	// ---- Insights ----------------------------------------------------------

	/** Insights with their live tiles on live dashboards. */
	private withTiles(insights: readonly StoredInsight[]): StoredInsight[] {
		const tiles = this.dashboards.liveTilesOf(insights.map((insight) => insight.id));
		return insights.map((insight) => ({
			...insight,
			dashboard_tiles: tiles.get(insight.id) ?? [],
		}));
	}

	createInsight(input: NewInsight): StoredInsight {
		return this.transact(() => {
			const id = this.insights.insert(
				{
					short_id: this.insights.freeShortId(),
					name: input.name,
					derived_name: input.derived_name,
					description: input.description,
					question: input.question,
					display: input.display,
					favorited: input.favorited,
					tags: input.tags,
					deleted: false,
					created_at: input.now,
					created_by: input.by,
					agent_made: input.agent === true,
					last_modified_at: input.now,
					last_modified_by: input.by,
					updated_at: input.now,
				},
				input.actions,
			);
			return this.insight(String(id)) as StoredInsight;
		});
	}

	/** One insight, by id or short id; a deleted one only where asked. */
	insight(ref: string, includeDeleted = false): StoredInsight | null {
		const found = this.insights.find(ref, includeDeleted);
		return found ? (this.withTiles([found])[0] as StoredInsight) : null;
	}

	/**
	 * An insight changed, PostHog's way: `last_modified_at` and `_by` move
	 * only for what changes it; deleted, every tile it has is hidden; brought
	 * back, they stay hidden, as PostHog leaves them (`deleted: false` is the
	 * one change a deleted insight is found for). Null for no such insight.
	 */
	updateInsight(ref: string, change: InsightChange): StoredInsight | null {
		return this.transact(() => {
			const current = this.insights.find(ref, change.deleted === false);
			if (!current) return null;
			const material = MATERIAL.some((field) => change[field] !== undefined);
			const { dashboard_tiles: _tiles, id, ...kept } = current;
			const next: InsightRecord = {
				...kept,
				...(change.name !== undefined ? { name: change.name } : {}),
				...(change.derived_name !== undefined ? { derived_name: change.derived_name } : {}),
				...(change.description !== undefined ? { description: change.description } : {}),
				...(change.question !== undefined ? { question: change.question } : {}),
				...(change.display !== undefined ? { display: change.display } : {}),
				...(change.favorited !== undefined ? { favorited: change.favorited } : {}),
				...(change.tags !== undefined ? { tags: change.tags } : {}),
				...(change.deleted !== undefined ? { deleted: change.deleted } : {}),
				...(material ? { last_modified_at: change.now, last_modified_by: change.by } : {}),
				updated_at: change.now,
			};
			this.insights.update(id, next);
			if (change.question !== undefined) this.insights.setActions(id, change.actions ?? []);
			if (change.deleted === true) this.hideTilesOf([id]);
			// Its alerts go with it, or with a question no alert can watch, as PostHog's do.
			if (
				change.deleted === true ||
				(change.question !== undefined && !isAlertable(change.question))
			)
				this.alerts.removeForInsight(id);
			// Its subscriptions go with it, paused and deleted ones too, and their deliveries, as PostHog's do (§5.40).
			if (change.deleted === true) this.subscriptions.removeForInsight(id);
			// Its share link goes off with it, and stays off brought back (§5.47).
			if (change.deleted === true) this.sharing.disable("insight", [id], change.now);
			return this.insight(String(id), true);
		});
	}

	/** Every tile of these insights soft-deleted, PostHog's `hide_tiles_for_insights`. */
	private hideTilesOf(insightIds: readonly number[]): void {
		for (const tile of this.dashboards.tilesOfInsights(insightIds))
			if (!tile.deleted) this.dashboards.putTile({ ...tile, deleted: true });
	}

	/** The filter a list asks for, its dashboards read as the insights on all of them. */
	private insightFilter(query: InsightListQuery): InsightFilter {
		const { dashboards, ...filter } = query;
		if (!dashboards?.length) return filter;
		const on = this.dashboards.insightsOnAll(dashboards);
		const ids = filter.ids ? on.filter((id) => (filter.ids as readonly number[]).includes(id)) : on;
		return { ...filter, ids };
	}

	/** A page of insights, with whether there are more. */
	listInsights(query: InsightListQuery & Omit<InsightPageQuery, keyof InsightFilter>): {
		insights: StoredInsight[];
		has_more: boolean;
	} {
		const page = this.insights.page({ ...query, ...this.insightFilter(query) });
		return { insights: this.withTiles(page.insights), has_more: page.has_more };
	}

	/** Every insight a list asks for, as a search ranks them. */
	insightSearchRows(query: InsightListQuery): InsightSearchRow[] {
		return this.insights.searchRows(this.insightFilter(query));
	}

	/** These insights, not deleted, in the order asked. */
	insightsById(ids: readonly number[]): StoredInsight[] {
		return this.withTiles(this.insights.byIds(ids));
	}

	/** The insights not deleted whose questions name the action. */
	insightsNamingAction(actionId: number): StoredInsight[] {
		return this.insights.namingAction(actionId);
	}

	/** How many insights not deleted name each action that any names. */
	actionReferenceCounts(): Record<number, number> {
		return Object.fromEntries(this.insights.actionCounts());
	}

	// ---- Dashboards --------------------------------------------------------

	/** A dashboard as read: its live tiles whose insight is not deleted, in reading order. */
	dashboard(id: number, includeDeleted = false): DashboardView | null {
		const dashboard = this.dashboards.get(id, includeDeleted);
		if (!dashboard) return null;
		const tiles = this.dashboards.tilesOf(id);
		const insights = new Map(
			this.withTiles(
				this.insights.byIds(
					tiles.flatMap((tile) => (tile.insight_id === null ? [] : [tile.insight_id])),
				),
			).map((insight) => [insight.id, insight]),
		);
		const texts = this.dashboards.texts(
			tiles.flatMap((tile) => (tile.text_id === null ? [] : [tile.text_id])),
		);
		const shown = tiles.filter((tile) => tile.insight_id === null || insights.has(tile.insight_id));
		return {
			dashboard,
			tiles: sortByLayout(shown).map((tile, order) => ({
				tile,
				order,
				insight: tile.insight_id === null ? null : (insights.get(tile.insight_id) ?? null),
				text: tile.text_id === null ? null : (texts.get(tile.text_id) ?? null),
			})),
		};
	}

	private view(id: number): DashboardView {
		return this.dashboard(id, true) as DashboardView;
	}

	/** A page of dashboards, PostHog's order, with whether there are more. */
	listDashboards(
		filter: DashboardFilter,
		limit: number,
		offset: number,
	): { dashboards: StoredDashboard[]; has_more: boolean } {
		return this.dashboards.page(filter, limit, offset);
	}

	dashboardSearchRows(filter: DashboardFilter): DashboardSearchRow[] {
		return this.dashboards.searchRows(filter);
	}

	dashboardsById(ids: readonly number[]): StoredDashboard[] {
		return this.dashboards.byIds(ids);
	}

	/**
	 * A dashboard made, PostHog's `create`: with `use_dashboard`, its live
	 * tiles copied — each the same insight or text (`copy_to_dashboard`), or
	 * with `duplicate_tiles`, a copy of each — and its filters unless others
	 * are sent.
	 */
	createDashboard(input: NewDashboard): DashboardOutcome {
		return this.write(() => {
			const source =
				input.use_dashboard === undefined ? null : this.dashboards.get(input.use_dashboard);
			if (input.use_dashboard !== undefined && !source)
				throw refuse(400, "invalid_value", "Invalid value provided", "use_dashboard");
			const mode: CreationMode = source ? "duplicate" : "default";
			const id = this.dashboards.insert({
				name: input.name,
				description: input.description,
				pinned: input.pinned,
				filters: input.filters ?? source?.filters ?? {},
				tags: input.tags,
				creation_mode: mode,
				deleted: false,
				created_at: input.now,
				created_by: input.by,
				agent_made: input.agent === true,
				updated_at: input.now,
			});
			if (source) {
				for (const { tile } of (this.dashboard(source.id) as DashboardView).tiles) {
					if (input.duplicate_tiles) this.deepCopy(tile, id, tile.layouts, input);
					else this.copyTo(tile, id);
				}
			}
			return { dashboard: this.view(id) };
		});
	}

	/**
	 * A tile's content placed on another dashboard, PostHog's
	 * `copy_to_dashboard`: a new tile, or a hidden twin there revived, with the
	 * source's display.
	 */
	private copyTo(tile: StoredTile, dashboardId: number): void {
		const display = {
			layouts: tile.layouts,
			color: tile.color,
			filters_overrides: tile.filters_overrides,
			show_description: tile.show_description,
			transparent_background: tile.transparent_background,
		};
		const twin = this.dashboards.tileFor(dashboardId, tile);
		if (twin) {
			if (!twin.deleted)
				throw refuse(400, "invalid_value", "Tile already exists on destination dashboard");
			this.dashboards.putTile({ ...twin, ...display, deleted: false });
			return;
		}
		this.dashboards.insertTile({
			dashboard_id: dashboardId,
			insight_id: tile.insight_id,
			text_id: tile.text_id,
			...display,
			deleted: false,
		});
	}

	/**
	 * A tile copied with its content, PostHog's `_deep_duplicate_tiles`: a new
	 * insight, named for the old with " (Copy)", or a new text, on a new tile
	 * with the old one's display and these layouts.
	 */
	private deepCopy(tile: StoredTile, dashboardId: number, layouts: Layouts, by: Writer): void {
		let insightId: number | null = null;
		let textId: number | null = null;
		if (tile.insight_id !== null) {
			const source = this.insights.byId(tile.insight_id);
			if (!source) return;
			const name = source.name ? `${source.name} (Copy)` : null;
			if (name !== null && name.length > MAX_NAME_LENGTH)
				throw refuse(
					400,
					"invalid_value",
					`Can't copy the insight "${source.name || source.derived_name || source.short_id}". name: Ensure this field has no more than ${MAX_NAME_LENGTH} characters.`,
					"use_dashboard",
				);
			insightId = this.insights.insert(
				{
					short_id: this.insights.freeShortId(),
					name,
					derived_name: source.derived_name,
					description: source.description,
					question: source.question,
					display: source.display,
					favorited: source.favorited,
					tags: source.tags,
					deleted: false,
					created_at: by.now,
					created_by: by.by,
					agent_made: by.agent === true,
					last_modified_at: by.now,
					last_modified_by: by.by,
					updated_at: by.now,
				},
				this.insights.actionsOf(source.id),
			);
		} else if (tile.text_id !== null) {
			const text = this.dashboards.text(tile.text_id);
			if (!text) return;
			textId = this.dashboards.insertText({
				body: text.body,
				created_at: by.now,
				created_by: by.by,
				last_modified_at: by.now,
				last_modified_by: null,
			});
		}
		this.dashboards.insertTile({
			dashboard_id: dashboardId,
			insight_id: insightId,
			text_id: textId,
			layouts,
			color: tile.color,
			filters_overrides: tile.filters_overrides,
			show_description: tile.show_description,
			transparent_background: tile.transparent_background,
			deleted: false,
		});
	}

	/**
	 * A dashboard changed, PostHog's `update`: brought back, every tile it has
	 * undeleted and every deleted insight with a tile on it restored
	 * (`_undo_delete_related_tiles`); deleted, every tile hidden and, with
	 * `delete_insights`, the insights whose only live tile was here deleted
	 * (`_delete_related_tiles`); then its fields, its tiles' display, and
	 * tiles duplicated onto it. Null for no such dashboard.
	 */
	updateDashboard(id: number, change: DashboardChange): DashboardOutcome | null {
		const outcome = this.write(() => {
			const current = this.dashboards.get(id, change.deleted === false);
			if (!current) return null;
			// Every tile changed must be on this dashboard, deleted or not, before anything is written.
			const tiles = new Map(this.dashboards.tilesOf(id, true).map((tile) => [tile.id, tile]));
			const missing = [
				...new Set((change.tiles ?? []).map((tile) => tile.id).filter((one) => !tiles.has(one))),
			].sort((a, b) => a - b);
			if (missing.length > 0)
				throw refuse(
					400,
					"invalid_value",
					`Tile IDs not found on this dashboard: [${missing.join(", ")}].`,
					"tiles",
				);
			if (current.deleted && change.deleted === false) {
				for (const tile of tiles.values())
					if (tile.deleted) this.dashboards.putTile({ ...tile, deleted: false });
				const restored = [...tiles.values()].flatMap((tile) =>
					tile.insight_id !== null && this.insights.byId(tile.insight_id, true)?.deleted
						? [tile.insight_id]
						: [],
				);
				this.insights.setDeleted(restored, false, change.now);
			}
			if (!current.deleted && change.deleted === true) {
				if (change.delete_insights) {
					const only = (this.dashboard(id) as DashboardView).tiles.flatMap(({ tile }) =>
						tile.insight_id !== null &&
						this.dashboards.tilesOfInsights([tile.insight_id]).filter((one) => !one.deleted)
							.length === 1
							? [tile.insight_id]
							: [],
					);
					this.insights.setDeleted(only, true, change.now);
					this.sharing.disable("insight", only, change.now);
				}
				for (const tile of this.dashboards.tilesOf(id))
					this.dashboards.putTile({ ...tile, deleted: true });
				// Its share link goes off with it, and stays off brought back (§5.47).
				this.sharing.disable("dashboard", [id], change.now);
			}
			this.dashboards.update(id, {
				...current,
				...(change.name !== undefined ? { name: change.name } : {}),
				...(change.description !== undefined ? { description: change.description } : {}),
				...(change.pinned !== undefined ? { pinned: change.pinned } : {}),
				...(change.tags !== undefined ? { tags: change.tags } : {}),
				...(change.filters !== undefined ? { filters: change.filters } : {}),
				...(change.deleted !== undefined ? { deleted: change.deleted } : {}),
				updated_at: change.now,
			});
			for (const tileChange of change.tiles ?? []) this.changeTile(tileChange);
			for (const duplicate of change.duplicate_tiles ?? []) {
				const tile = this.dashboards.tile(duplicate.id);
				if (!tile || tile.deleted || tile.dashboard_id !== id)
					throw refuse(
						400,
						"invalid_value",
						`Tile IDs not found on this dashboard: [${duplicate.id}].`,
						"duplicate_tiles",
					);
				this.deepCopy(tile, id, duplicate.layouts, change);
			}
			return { dashboard: this.view(id) };
		});
		return outcome;
	}

	/**
	 * A tile's display changed, PostHog's `_update_existing_tile_display_fields`:
	 * never a new tile; `layouts` merged over what it has, which must then hold
	 * `sm`.
	 */
	private changeTile(change: TileChange): void {
		const tile = this.dashboards.tile(change.id) as StoredTile;
		let layouts = tile.layouts;
		if (change.layouts !== undefined) {
			layouts = { ...tile.layouts, ...change.layouts };
			if (Object.keys(change.layouts).length > 0 && layouts.sm === undefined)
				throw refuse(400, "missing_field", "This field is required.", `${change.at}.layouts.sm`);
		}
		this.dashboards.putTile({
			...tile,
			layouts,
			...(change.color !== undefined ? { color: change.color } : {}),
			...(change.filters_overrides !== undefined
				? { filters_overrides: change.filters_overrides }
				: {}),
			...(change.show_description !== undefined
				? { show_description: change.show_description }
				: {}),
			...(change.transparent_background !== undefined
				? { transparent_background: change.transparent_background }
				: {}),
			...(change.deleted !== undefined ? { deleted: change.deleted } : {}),
		});
	}

	/** A live dashboard, or the refusal its tile actions answer: PostHog's 404. */
	private liveDashboard(id: number): StoredDashboard {
		const dashboard = this.dashboards.get(id);
		if (!dashboard) throw noDashboard(id);
		return dashboard;
	}

	/** A live tile of a live dashboard, or 404. */
	private liveTile(dashboardId: number, tileId: number): StoredTile {
		const tile = this.dashboards.tile(tileId);
		if (!tile || tile.deleted || tile.dashboard_id !== dashboardId) throw noTile(tileId);
		return tile;
	}

	private tileView(dashboardId: number, tileId: number): TileView {
		const shown = this.view(dashboardId).tiles.find(({ tile }) => tile.id === tileId);
		if (shown) return shown;
		// Not shown, its insight deleted: as it is.
		const tile = this.dashboards.tile(tileId) as StoredTile;
		return {
			tile,
			order: -1,
			insight: null,
			text: tile.text_id === null ? null : this.dashboards.text(tile.text_id),
		};
	}

	/**
	 * An insight put on a dashboard: a new tile, or its hidden one there
	 * revived, as PostHog revives it rather than make a second; with the
	 * display sent, or the revived tile's own.
	 */
	createInsightTile(dashboardId: number, input: NewInsightTile): TileOutcome {
		return this.write(() => {
			this.liveDashboard(dashboardId);
			const insight = this.insights.find(input.insight);
			if (!insight)
				throw refuse(
					400,
					"invalid_value",
					`there is no insight with the id or short id ${input.insight}`,
					"insight",
				);
			const display = {
				...(input.layouts !== undefined ? { layouts: input.layouts } : {}),
				...(input.color !== undefined ? { color: input.color } : {}),
				...(input.filters_overrides !== undefined
					? { filters_overrides: input.filters_overrides }
					: {}),
				...(input.show_description !== undefined
					? { show_description: input.show_description }
					: {}),
				...(input.transparent_background !== undefined
					? { transparent_background: input.transparent_background }
					: {}),
			};
			const twin = this.dashboards.tileFor(dashboardId, { insight_id: insight.id, text_id: null });
			if (twin && !twin.deleted)
				throw refuse(400, "invalid_value", "This insight is already on this dashboard.", "insight");
			if (twin) {
				this.dashboards.putTile({ ...twin, ...display, deleted: false });
				return { tile: this.tileView(dashboardId, twin.id) };
			}
			const tileId = this.dashboards.insertTile({
				dashboard_id: dashboardId,
				insight_id: insight.id,
				text_id: null,
				layouts: {},
				color: null,
				filters_overrides: {},
				show_description: null,
				transparent_background: null,
				...display,
				deleted: false,
			});
			return { tile: this.tileView(dashboardId, tileId) };
		});
	}

	/** A text put on a dashboard, PostHog's `create_text_tile`. */
	createTextTile(dashboardId: number, input: NewTextTile): TileOutcome {
		return this.write(() => {
			this.liveDashboard(dashboardId);
			const textId = this.dashboards.insertText({
				body: input.body,
				created_at: input.now,
				created_by: input.by,
				last_modified_at: input.now,
				last_modified_by: null,
			});
			const tileId = this.dashboards.insertTile({
				dashboard_id: dashboardId,
				insight_id: null,
				text_id: textId,
				layouts: input.layouts ?? {},
				color: input.color ?? null,
				filters_overrides: {},
				show_description: input.show_description ?? null,
				transparent_background: input.transparent_background ?? null,
				deleted: false,
			});
			return { tile: this.tileView(dashboardId, tileId) };
		});
	}

	/** A text tile's body, layouts or color changed, PostHog's `update_text_tile`: layouts replaced. */
	updateTextTile(dashboardId: number, change: TextTileChange): TileOutcome {
		return this.write(() => {
			this.liveDashboard(dashboardId);
			const tile = this.liveTile(dashboardId, change.tile_id);
			if (tile.text_id === null)
				throw refuse(400, "invalid_value", "Tile is not a text tile.", "tile_id");
			const text = this.dashboards.text(tile.text_id) as StoredText;
			this.dashboards.putText({
				...text,
				...(change.body !== undefined ? { body: change.body } : {}),
				last_modified_at: change.now,
				last_modified_by: change.by,
			});
			this.dashboards.putTile({
				...tile,
				...(change.layouts !== undefined ? { layouts: change.layouts } : {}),
				...(change.color !== undefined ? { color: change.color } : {}),
			});
			return { tile: this.tileView(dashboardId, tile.id) };
		});
	}

	/**
	 * A tile taken off its dashboard, PostHog's `delete_tile`: soft-deleted,
	 * its insight or text kept, and the tiles left pulled up into its gap.
	 */
	deleteTile(dashboardId: number, tileId: number): Done {
		return this.write(() => {
			this.liveDashboard(dashboardId);
			const tile = this.liveTile(dashboardId, tileId);
			this.dashboards.putTile({ ...tile, deleted: true });
			const remaining = this.dashboards.tilesOf(dashboardId);
			const moved = compact(remaining);
			for (const one of remaining) {
				const layouts = moved.get(one.id);
				if (layouts) this.dashboards.putTile({ ...one, layouts });
			}
			return { done: true as const };
		});
	}

	/**
	 * A tile moved to another dashboard, PostHog's `move_tile`: a hidden twin
	 * there removed first; a live one refused. The source dashboard, as after.
	 */
	moveTile(dashboardId: number, toDashboardId: number, tileId: number): DashboardOutcome {
		return this.write(() => {
			this.liveDashboard(dashboardId);
			const tile = this.liveTile(dashboardId, tileId);
			this.liveDashboard(toDashboardId);
			const twin = this.dashboards.tileFor(toDashboardId, tile);
			if (twin && twin.id !== tile.id) {
				if (!twin.deleted)
					throw refuse(
						400,
						"invalid_value",
						"Invalid request data for moving tile.",
						"to_dashboard",
					);
				this.dashboards.removeTile(twin.id);
			}
			this.dashboards.putTile({ ...tile, dashboard_id: toDashboardId });
			return { dashboard: this.view(dashboardId) };
		});
	}

	/**
	 * A tile's insight or text put on this dashboard too, PostHog's
	 * `copy_tile`: the same insight or text, not a copy; a hidden twin here
	 * revived. This dashboard, as after.
	 */
	copyTile(dashboardId: number, fromDashboardId: number, tileId: number): DashboardOutcome {
		return this.write(() => {
			this.liveDashboard(dashboardId);
			if (fromDashboardId === dashboardId)
				throw refuse(
					400,
					"invalid_value",
					"Destination must be a different dashboard than the source.",
					"fromDashboardId",
				);
			this.liveDashboard(fromDashboardId);
			const tile = this.liveTile(fromDashboardId, tileId);
			const twin = this.dashboards.tileFor(dashboardId, tile);
			if (twin && !twin.deleted)
				throw refuse(
					400,
					"invalid_value",
					tile.insight_id !== null
						? "This insight is already on the destination dashboard."
						: "This text card is already on the destination dashboard.",
					"tileId",
				);
			this.copyTo(tile, dashboardId);
			return { dashboard: this.view(dashboardId) };
		});
	}

	/**
	 * Tiles laid out again in the order given, PostHog's `reorder_tiles`;
	 * those left out keep their layouts. Each must be a live tile of this
	 * dashboard, and named once.
	 */
	reorderTiles(
		dashboardId: number,
		order: readonly number[],
		mode: ReorderLayout,
	): DashboardOutcome {
		return this.write(() => {
			this.liveDashboard(dashboardId);
			if (new Set(order).size !== order.length)
				throw refuse(400, "invalid_value", "tile_order must contain unique tile IDs", "tile_order");
			const tiles = new Map(this.dashboards.tilesOf(dashboardId).map((tile) => [tile.id, tile]));
			const missing = [...new Set(order)].filter((id) => !tiles.has(id)).sort((a, b) => a - b);
			if (missing.length > 0)
				throw refuse(
					404,
					"not_found",
					`Tile IDs not found on this dashboard: [${missing.join(", ")}]`,
				);
			const layouts = reorder(
				order,
				new Map(order.map((id) => [id, (tiles.get(id) as StoredTile).layouts])),
				mode,
			);
			for (const [id, laid] of layouts)
				this.dashboards.putTile({ ...(tiles.get(id) as StoredTile), layouts: laid });
			return { dashboard: this.view(dashboardId) };
		});
	}

	// ---- Share links (§5.47) ------------------------------------------------

	/** Whether what a share names is there: an insight or a dashboard, not deleted. */
	private shareable(kind: ShareKind, id: number): boolean {
		return kind === "insight" ? this.insights.byId(id) !== null : this.dashboards.get(id) !== null;
	}

	changeShare(kind: ShareKind, id: number, change: ShareChange, by: Writer): Outcome<ShareChanged> {
		return this.sharing.change(kind, id, change, by, () => this.shareable(kind, id));
	}

	rotateShare(kind: ShareKind, id: number, by: Writer): Outcome<ShareChanged> {
		return this.sharing.rotate(kind, id, by, () => this.shareable(kind, id));
	}

	addSharePassword(
		kind: ShareKind,
		id: number,
		password: { hash: string; note: string },
		by: Writer,
	): Outcome<{ password: SharePasswordView; share: StoredShare }> {
		return this.sharing.addPassword(kind, id, password, by, () => this.shareable(kind, id));
	}

	/**
	 * What a share link shows, by its token: the share, on, and its insight or
	 * its dashboard as read, live tiles only. Null for a token no share has,
	 * a share off, or what it shares deleted: a link says nothing of which.
	 */
	shared(token: string): SharedObject | null {
		const share = this.sharing.byToken(token);
		if (!share?.enabled) return null;
		if (share.kind === "insight") {
			const insight = this.insights.byId(share.object);
			return insight ? { share, insight } : null;
		}
		const dashboard = this.dashboard(share.object);
		return dashboard ? { share, dashboard } : null;
	}

	/** A shared link's passwords' hashes, for its unlock to check: null where the link shows nothing. */
	sharePasswords(
		token: string,
	): { share: StoredShare; hashes: Array<{ id: number; hash: string }> } | null {
		const found = this.shared(token);
		return found ? { share: found.share, hashes: this.sharing.hashes(found.share.id) } : null;
	}
}

/** What a share link shows: the share, and its insight or its dashboard. */
export type SharedObject =
	| { share: StoredShare; insight: StoredInsight }
	| { share: StoredShare; dashboard: DashboardView };

/** What the object reads of its Worker's environment: alerts' checks and settings (API.md §5.29). */
export interface LibraryEnv {
	/** Each alert check a Workflow instance, which the alarm starts. Without it, alerts are kept and never checked. */
	ALERT_CHECKS?: Workflow<AlertCheckParams>;
	/** The project's time zone, which alerts' schedules, weekends and quiet hours are kept in: UTC when unset. */
	PROJECT_TIMEZONE?: string;
	/** `sunday` or `monday`: where a weekly insight's interval starts. */
	WEEK_START?: string;
	/** The most alerts a project keeps: 200 unless set. */
	ALERTS_MAX?: string | number;
	/** The most enabled real-time alerts a project keeps: 10 unless set. */
	REAL_TIME_ALERTS_MAX?: string | number;
	/** The most the project's alert checks read a UTC day, every kind's: 100 GB unless set. */
	ALERTS_DAILY_BYTES?: string | number;
	/** The most live alerts a project keeps: 25 unless set. */
	LIVE_ALERTS_MAX?: string | number;
	/**
	 * The destinations' queue, where the alarm sends a live alert's notice the
	 * Worker that observed did not say it sent (API.md §5.29).
	 */
	DESTINATIONS_QUEUE?: LiveNoticeQueue;
	/**
	 * Each subscription's delivery a Workflow instance (API.md §5.40), which
	 * the alarm starts when it is due, and the API when one is asked for.
	 * Without it, subscriptions are kept and never sent.
	 */
	SUBSCRIPTION_DELIVERIES?: Workflow<SubscriptionDeliveryParams>;
	/** The most subscriptions a project keeps, paused ones among them: 200 unless set. */
	SUBSCRIPTIONS_MAX?: string | number;
}

/** The Durable Object: the work above over its own SQLite. */
export class LibraryDO<Env extends LibraryEnv = LibraryEnv> extends DurableObject<Env> {
	private work: Library | null = null;
	private held: SqlStorage | null = null;

	/** The object's SQL, held to Cloudflare's limits where its env sets `SQL_LIMITS_STRICT`. */
	private get sql(): SqlStorage {
		return (this.held ??= objectSql(this.ctx.storage.sql, this.env));
	}

	/**
	 * Every call names its project first, kept for what will run without one
	 * (an alarm), as the imports object keeps its.
	 */
	private of(project: string): Library {
		const sql = this.sql;
		if (!this.work) {
			sql.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
			this.work = new Library(sql as unknown as Sql, {
				transact: (write) => this.ctx.storage.transactionSync(write),
			});
		}
		sql.exec(
			"INSERT INTO meta (key, value) VALUES ('project', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
			project,
		);
		return this.work;
	}

	createInsight(project: string, input: NewInsight) {
		return this.of(project).createInsight(input);
	}
	insight(project: string, ref: string, includeDeleted = false) {
		return this.of(project).insight(ref, includeDeleted);
	}
	async updateInsight(project: string, ref: string, change: InsightChange) {
		const done = this.of(project).updateInsight(ref, change);
		// Restored, its subscriptions may be due at once (§5.40): the alarm is set for them.
		if (change.deleted === false) await this.armAlerts(change.now);
		return done;
	}
	listInsights(project: string, query: Parameters<Library["listInsights"]>[0]) {
		return this.of(project).listInsights(query);
	}
	insightSearchRows(project: string, query: InsightListQuery) {
		return this.of(project).insightSearchRows(query);
	}
	insightsById(project: string, ids: number[]) {
		return this.of(project).insightsById(ids);
	}
	insightsNamingAction(project: string, actionId: number) {
		return this.of(project).insightsNamingAction(actionId);
	}
	actionReferenceCounts(project: string) {
		return this.of(project).actionReferenceCounts();
	}
	dashboard(project: string, id: number) {
		return this.of(project).dashboard(id);
	}
	listDashboards(project: string, filter: DashboardFilter, limit: number, offset: number) {
		return this.of(project).listDashboards(filter, limit, offset);
	}
	dashboardSearchRows(project: string, filter: DashboardFilter) {
		return this.of(project).dashboardSearchRows(filter);
	}
	dashboardsById(project: string, ids: number[]) {
		return this.of(project).dashboardsById(ids);
	}
	createDashboard(project: string, input: NewDashboard) {
		return this.of(project).createDashboard(input);
	}
	async updateDashboard(project: string, id: number, change: DashboardChange) {
		const done = this.of(project).updateDashboard(id, change);
		// Restored, its subscriptions and its insights' may be due at once (§5.40): the alarm is set for them.
		if (change.deleted === false) await this.armAlerts(change.now);
		return done;
	}
	createInsightTile(project: string, dashboardId: number, input: NewInsightTile) {
		return this.of(project).createInsightTile(dashboardId, input);
	}
	createTextTile(project: string, dashboardId: number, input: NewTextTile) {
		return this.of(project).createTextTile(dashboardId, input);
	}
	updateTextTile(project: string, dashboardId: number, change: TextTileChange) {
		return this.of(project).updateTextTile(dashboardId, change);
	}
	deleteTile(project: string, dashboardId: number, tileId: number) {
		return this.of(project).deleteTile(dashboardId, tileId);
	}
	moveTile(project: string, dashboardId: number, toDashboardId: number, tileId: number) {
		return this.of(project).moveTile(dashboardId, toDashboardId, tileId);
	}
	copyTile(project: string, dashboardId: number, fromDashboardId: number, tileId: number) {
		return this.of(project).copyTile(dashboardId, fromDashboardId, tileId);
	}
	reorderTiles(project: string, dashboardId: number, order: number[], mode: ReorderLayout) {
		return this.of(project).reorderTiles(dashboardId, order, mode);
	}

	// Share links (API.md §5.47).
	share(project: string, kind: ShareKind, id: number) {
		return this.of(project).sharing.get(kind, id);
	}
	changeShare(project: string, kind: ShareKind, id: number, change: ShareChange, by: Writer) {
		return this.of(project).changeShare(kind, id, change, by);
	}
	rotateShare(project: string, kind: ShareKind, id: number, by: Writer) {
		return this.of(project).rotateShare(kind, id, by);
	}
	addSharePassword(
		project: string,
		kind: ShareKind,
		id: number,
		password: { hash: string; note: string },
		by: Writer,
	) {
		return this.of(project).addSharePassword(kind, id, password, by);
	}
	removeSharePassword(project: string, kind: ShareKind, id: number, passwordId: number) {
		return this.of(project).sharing.removePassword(kind, id, passwordId);
	}
	shared(project: string, token: string) {
		return this.of(project).shared(token);
	}
	sharePasswords(project: string, token: string) {
		return this.of(project).sharePasswords(token);
	}
	openShareSession(
		project: string,
		token: string,
		passwordId: number,
		sessionHash: string,
		now: number,
	) {
		return this.of(project).sharing.openSession(token, passwordId, sessionHash, now);
	}
	shareUnlocked(project: string, shareId: number, sessionHash: string, now: number) {
		return this.of(project).sharing.unlocks(shareId, sessionHash, now);
	}

	// Campaign links (API.md §5.71).
	createLink(project: string, input: NewLink) {
		return this.of(project).links.create(input);
	}
	link(project: string, id: string) {
		return this.of(project).links.get(id);
	}
	linkByKey(project: string, key: string) {
		return this.of(project).links.byKey(key);
	}
	updateLink(project: string, id: string, change: LinkChange) {
		return this.of(project).links.update(id, change);
	}
	listLinks(project: string, query: LinkQuery) {
		return this.of(project).links.list(query);
	}

	// AI visibility's prompts (API.md §5.72).
	createVisibilityPrompt(project: string, input: NewVisibilityPrompt) {
		return this.of(project).visibilityPrompts.create(input);
	}
	visibilityPrompt(project: string, id: string) {
		return this.of(project).visibilityPrompts.get(id);
	}
	updateVisibilityPrompt(project: string, id: string, change: VisibilityPromptChange) {
		return this.of(project).visibilityPrompts.update(id, change);
	}
	listVisibilityPrompts(project: string, archived?: boolean) {
		return this.of(project).visibilityPrompts.list(archived);
	}

	// Annotations, notebooks and recording playlists (API.md §5.30 to §5.32).
	createAnnotation(project: string, input: NewAnnotation) {
		return this.of(project).annotations.create(input);
	}
	annotation(project: string, id: number) {
		return this.of(project).annotations.get(id);
	}
	updateAnnotation(project: string, id: number, change: AnnotationChange) {
		return this.of(project).annotations.update(id, change);
	}
	listAnnotations(project: string, query: AnnotationQuery) {
		return this.of(project).annotations.list(query);
	}
	createNotebook(project: string, input: NewNotebook) {
		return this.of(project).notebooks.create(input);
	}
	notebook(project: string, shortId: string) {
		return this.of(project).notebooks.get(shortId);
	}
	updateNotebook(project: string, shortId: string, change: NotebookChange) {
		return this.of(project).notebooks.update(shortId, change);
	}
	listNotebooks(project: string, query: NotebookQuery) {
		return this.of(project).notebooks.list(query);
	}
	notebookRevisions(project: string, shortId: string) {
		return this.of(project).notebooks.revisions(shortId);
	}
	notebookRevision(project: string, shortId: string, version: number) {
		return this.of(project).notebooks.revision(shortId, version);
	}
	createPlaylist(project: string, input: NewPlaylist) {
		return this.of(project).playlists.create(input);
	}
	playlist(project: string, shortId: string, now: number) {
		return this.of(project).playlists.get(shortId, now);
	}
	updatePlaylist(project: string, shortId: string, change: PlaylistChange) {
		return this.of(project).playlists.update(shortId, change);
	}
	listPlaylists(project: string, query: PlaylistQuery) {
		return this.of(project).playlists.list(query);
	}
	pinRecordings(project: string, shortId: string, pins: Pin[], now: number) {
		return this.of(project).playlists.pin(shortId, pins, now);
	}
	unpinRecordings(project: string, shortId: string, sessionIds: string[], single: boolean) {
		return this.of(project).playlists.unpin(shortId, sessionIds, single);
	}
	playlistPins(project: string, shortId: string) {
		return this.of(project).playlists.pins(shortId);
	}
	syntheticSessions(project: string, shortId: string, now: number) {
		return this.of(project).playlists.syntheticSessions(shortId, now);
	}
	keepSyntheticSessions(project: string, shortId: string, sessionIds: string[], now: number) {
		this.of(project).playlists.keepSyntheticSessions(shortId, sessionIds, now);
	}

	// Endpoints (API.md §5.36).
	createEndpoint(project: string, input: NewEndpoint) {
		return this.of(project).endpoints.create(input);
	}
	endpoint(project: string, name: string, version?: number) {
		return this.of(project).endpoints.read(name, version);
	}
	listEndpoints(project: string, filter: EndpointFilter) {
		return this.of(project).endpoints.list(filter);
	}
	endpointVersions(project: string, name: string, limit: number, offset: number) {
		return this.of(project).endpoints.versions(name, limit, offset);
	}
	updateEndpoint(project: string, name: string, change: EndpointChange) {
		return this.of(project).endpoints.update(name, change);
	}
	deleteEndpoint(project: string, name: string, now: number) {
		return this.of(project).endpoints.remove(name, now);
	}
	recordEndpointRun(project: string, run: RunRecord) {
		this.of(project).endpoints.record(run);
	}

	// Agents' tool calls and reported gaps (API.md §5.48).
	recordAgentCalls(project: string, calls: AgentCall[], failuresToTell?: number) {
		return this.of(project).agents.recordCalls(calls, failuresToTell);
	}
	releaseToolAlert(project: string, tool: string, at: number) {
		this.of(project).agents.releaseAlert(tool, at);
	}
	releaseToolRecovery(project: string, tool: string, at: number) {
		this.of(project).agents.releaseRecovery(tool, at);
	}
	agentCalls(project: string, query: AgentCallQuery) {
		return this.of(project).agents.calls(query);
	}
	agentCallBreakdown(project: string, by: AgentCallBreakdown, query: AgentCallQuery) {
		return this.of(project).agents.breakdown(by, query);
	}
	reportAgentGap(project: string, gap: NewAgentGap) {
		return this.of(project).agents.reportGap(gap);
	}
	agentGaps(project: string, query: AgentGapQuery) {
		return this.of(project).agents.gaps(query);
	}

	// Who wrote here (API.md §5.51).
	notePrincipal(project: string, id: string, label: string, at: number) {
		this.of(project).principals.note(id, label, at);
	}
	principals(project: string, ids: string[]) {
		return this.of(project).principals.lookup(ids);
	}
	seedPrincipals(project: string, found: Principal[], at: number, ids: string[]) {
		return this.of(project).principals.seed(found, at, ids);
	}
	endpointUsage(project: string, query: UsageQuery) {
		return this.of(project).endpoints.usage(query);
	}
	endpointFailures(project: string, name: string, query: FailureQuery) {
		return this.of(project).endpoints.failures(name, query);
	}

	// Event and property definitions (API.md §4.6).
	eventDefinitions(project: string) {
		return this.of(project).definitions.events();
	}
	writeEventDefinition(project: string, name: string, change: EventDefinitionChange) {
		return this.of(project).definitions.writeEvent(name, change);
	}
	forgetEventDefinition(project: string, name: string) {
		return this.of(project).definitions.forgetEvent(name);
	}
	propertyDefinitions(project: string, owner: PropertyOwner) {
		return this.of(project).definitions.properties(owner);
	}
	writePropertyDefinition(
		project: string,
		owner: PropertyOwner,
		name: string,
		change: PropertyDefinitionChange,
	) {
		return this.of(project).definitions.writeProperty(owner, name, change);
	}
	forgetPropertyDefinition(project: string, owner: PropertyOwner, name: string) {
		return this.of(project).definitions.forgetProperty(owner, name);
	}

	// Skills (API.md §5.44).
	createSkill(project: string, input: NewSkill) {
		return this.of(project).skills.create(input);
	}
	skill(project: string, name: string, version?: number) {
		return this.of(project).skills.read(name, version);
	}
	skillFile(project: string, name: string, path: string, version?: number) {
		return this.of(project).skills.file(name, path, version);
	}
	listSkills(project: string, query: SkillListQuery) {
		return this.of(project).skills.list(query);
	}
	skillNames(project: string, most: number) {
		return this.of(project).skills.names(most);
	}
	skillVersions(
		project: string,
		name: string,
		page: { limit: number; offset?: number; before_version?: number },
	) {
		return this.of(project).skills.versions(name, page);
	}
	publishSkill(project: string, name: string, change: SkillPublish) {
		return this.of(project).skills.publish(name, change);
	}
	createSkillFile(project: string, name: string, file: SkillFileInput, write: SkillFileWrite) {
		return this.of(project).skills.createFile(name, file, write);
	}
	deleteSkillFile(project: string, name: string, path: string, write: SkillFileWrite) {
		return this.of(project).skills.deleteFile(name, path, write);
	}
	renameSkillFile(
		project: string,
		name: string,
		oldPath: string,
		newPath: string,
		write: SkillFileWrite,
	) {
		return this.of(project).skills.renameFile(name, oldPath, newPath, write);
	}
	archiveSkill(project: string, name: string, now: number) {
		return this.of(project).skills.archive(name, now);
	}
	duplicateSkill(project: string, name: string, newName: string, writer: SkillWriter) {
		return this.of(project).skills.duplicate(name, newName, writer);
	}
	renameSkill(project: string, name: string, newName: string, now: number) {
		return this.of(project).skills.rename(name, newName, now);
	}

	// Prompts (API.md §5.42).
	createPrompt(project: string, input: NewPrompt) {
		return this.of(project).prompts.create(input);
	}
	fetchPrompt(
		project: string,
		segment: string,
		selector: { version?: number; label?: string },
		resolve: boolean,
	) {
		return this.of(project).prompts.fetch(segment, selector, resolve);
	}
	listPrompts(project: string, query: PromptListQuery) {
		return this.of(project).prompts.list(query);
	}
	promptVersions(project: string, name: string, query: Parameters<Prompts["versions"]>[1]) {
		return this.of(project).prompts.versions(name, query);
	}
	publishPrompt(project: string, segment: string, change: PromptPublish) {
		return this.of(project).prompts.publish(segment, change);
	}
	archivePrompt(project: string, name: string, now: number) {
		return this.of(project).prompts.archive(name, now);
	}
	duplicatePrompt(project: string, name: string, newName: string, writer: Writer) {
		return this.of(project).prompts.duplicate(name, newName, writer);
	}
	setPromptLabel(project: string, name: string, label: string, version: number, writer: Writer) {
		return this.of(project).prompts.setLabel(name, label, version, writer);
	}
	removePromptLabel(project: string, name: string, label: string) {
		return this.of(project).prompts.removeLabel(name, label);
	}

	// Insight alerts (API.md §5.29): the alarm is their schedule.
	/**
	 * The vars its alerts are kept by: the Worker's, or, in a deployment of
	 * several projects, this object's project's (API.md §3.2).
	 */
	protected alertVars(): LibraryEnv {
		return this.env;
	}
	private alertSettings(): AlertSettings {
		const vars = this.alertVars();
		return alertSettingsOf(vars, scheduleZone(vars.PROJECT_TIMEZONE));
	}
	/** The alarm set for when alerts next need it, where they need it at all. */
	private async armAlerts(now: number): Promise<void> {
		const times = [
			this.work?.alerts.nextAlarm(now, this.env.ALERT_CHECKS !== undefined) ?? null,
			// Subscriptions' deliveries (API.md §5.40), on the same alarm.
			this.work?.subscriptions.nextAlarm(now, this.env.SUBSCRIPTION_DELIVERIES !== undefined) ??
				null,
			// Live alerts' minute, readings of the table and upkeep (API.md §5.29), on the same alarm.
			this.work?.live.nextAlarm(now, this.env.ALERT_CHECKS !== undefined) ?? null,
		].filter((at): at is number => at !== null);
		if (times.length === 0) return;
		const at = Math.min(...times);
		await this.ctx.storage.setAlarm(at);
		await this.alarmSet(at);
	}
	/**
	 * Told each time the alarm is set, inside its run or out of it: a check's
	 * Workflow reporting back moves it from the check's hold to the next one
	 * due, hours on, which whatever watches the alarm needs to know.
	 */
	protected async alarmSet(_at: number): Promise<void> {}
	async createAlert(project: string, input: NewAlert) {
		const done = this.of(project).alerts.create(input, this.alertSettings());
		await this.armAlerts(input.now);
		return done;
	}
	alert(project: string, id: string, query?: ChecksQuery) {
		return this.of(project).alerts.alert(id, query);
	}
	async updateAlert(project: string, id: string, change: AlertChange) {
		const done = this.of(project).alerts.update(id, change, this.alertSettings());
		await this.armAlerts(change.now);
		return done;
	}
	deleteAlert(project: string, id: string) {
		return this.of(project).alerts.remove(id);
	}
	listAlerts(project: string, filter: AlertFilter) {
		return this.of(project).alerts.list(filter);
	}
	alertIdsOnInsight(project: string, insightId: number) {
		return this.of(project).alerts.idsOnInsight(insightId);
	}
	admitAlertTestDelivery(project: string, now: number) {
		return this.of(project).alerts.admitTestDelivery(now);
	}
	alertCheckContext(project: string, alertId: string) {
		const settings = this.alertSettings();
		return this.of(project).alerts.checkContext(alertId, settings.timezone, Date.now(), settings);
	}
	async recordAlertCheck(
		project: string,
		alertId: string,
		instance: string,
		fingerprint: string,
		outcome: CheckOutcome,
		now: number,
	) {
		const done = this.of(project).alerts.record(
			alertId,
			instance,
			fingerprint,
			outcome,
			now,
			this.alertSettings(),
			project,
		);
		await this.armAlerts(now);
		return done;
	}
	async recordFailedAlertCheck(
		project: string,
		alertId: string,
		instance: string,
		fingerprint: string | null,
		error: CheckError,
		now: number,
	) {
		const done = this.of(project).alerts.recordFailure(
			alertId,
			instance,
			fingerprint,
			error,
			now,
			this.alertSettings(),
			project,
		);
		await this.armAlerts(now);
		return done;
	}
	alertNotification(project: string, checkId: string) {
		return this.of(project).alerts.pendingNotification(checkId);
	}

	recordAlertDelivery(
		project: string,
		checkId: string,
		targets: ActiveAlertDestination[],
		now: number,
	) {
		return this.of(project).alerts.recordDelivery(checkId, targets, now);
	}

	// Live alerts (API.md §5.29): what the edge matches is published on every change.
	/**
	 * The compiled live alerts handed to where the edge reads them: the flags
	 * object's definitions copy, in a deployment that has one. Nothing here;
	 * a failure is the caller's to log, the alarm publishing them again.
	 */
	protected async publishLiveAlerts(
		_project: string,
		_definitions: ReturnType<LiveAlertBook["definitions"]>,
		_now: number,
	): Promise<void> {}
	/** The live alerts published, or, where that failed, marked to be published by the alarm a minute on. */
	private async published(project: string, now: number): Promise<void> {
		const work = this.of(project);
		try {
			await this.publishLiveAlerts(project, work.live.definitions(), now);
			work.live.markPublished(true, now);
		} catch (error) {
			console.error(
				"live alerts not published; the alarm tries again",
				error instanceof Error ? error.message : "error",
			);
			work.live.markPublished(false, now);
			await this.armAlerts(now);
		}
	}
	private liveSettings() {
		return liveSettingsOf(this.alertVars());
	}
	async createLiveAlert(project: string, input: NewLiveAlert): Promise<LiveAlertOutcome> {
		const done = this.of(project).live.create(input, this.liveSettings());
		if ("alert" in done && !input.dry) {
			await this.published(project, input.now);
			// Its reading of the table, and upkeep, are the alarm's.
			await this.armAlerts(input.now);
		}
		return done;
	}
	liveAlert(project: string, id: string) {
		return this.of(project).live.alert(id);
	}
	async updateLiveAlert(
		project: string,
		id: string,
		change: LiveAlertChange,
	): Promise<LiveAlertOutcome | null> {
		const done = this.of(project).live.update(id, change, this.liveSettings());
		if (done && "alert" in done && !change.dry) {
			await this.published(project, change.now);
			await this.armAlerts(change.now);
		}
		return done;
	}
	async deleteLiveAlert(project: string, id: string, now: number): Promise<boolean> {
		const gone = this.of(project).live.remove(id);
		if (gone) await this.published(project, now);
		return gone;
	}
	listLiveAlerts(project: string, filter: { created_by?: string }) {
		return this.of(project).live.list(filter);
	}
	liveReading(project: string, id: string, now: number) {
		return this.of(project).live.reading(id, now);
	}
	/** The live alerts an hour is held to the committed table for, each with its count of it (API.md §5.29). */
	liveHourTargets(project: string, hour: number) {
		return this.of(project).live.hourTargets(hour);
	}
	/** An hour's checks against the committed table written, kept a week. */
	recordLiveDrift(
		project: string,
		hour: number,
		checked: Array<{ alert_id: string; live: number; stored: number | null; error: string | null }>,
		now: number,
	): void {
		this.of(project).live.recordDrift(hour, checked, now);
	}
	/** The live alerts whose newest hour checked differed from the table by more than 5%. */
	liveDrifted(project: string) {
		return this.of(project).live.drifted();
	}
	/**
	 * A stored batch's matches counted and judged (API.md §5.29): the notices
	 * the Worker sends at once and then says so (`liveNoticesSent`); one it
	 * does not, the alarm sends a minute on. An alert that stopped judging is
	 * no longer matched.
	 */
	async observeLive(project: string, matched: LiveMatched[], now: number): Promise<LiveNotice[]> {
		const vars = this.alertVars();
		const observed = this.of(project).live.observe(matched, {
			now,
			timezone: scheduleZone(vars.PROJECT_TIMEZONE),
		});
		if (observed.republish) await this.published(project, now);
		if (observed.notices.length > 0 || this.work?.live.nextAlarm(now) != null)
			await this.armAlerts(now);
		return observed.notices;
	}
	/** Notices the Worker that observed sent: the alarm leaves them be. */
	liveNoticesSent(project: string, ids: string[], now: number): void {
		this.of(project).live.noticesSent(ids, now);
	}
	/**
	 * What a live alert's reading of the table needs (API.md §5.29): what it
	 * reads for, and the project's daily budget for alert checks, which it is
	 * held to. Null where it reads nothing now.
	 */
	liveSeedContext(project: string, alertId: string, now: number) {
		const work = this.of(project);
		const context = work.live.seedContext(alertId);
		if (!context) return null;
		return { ...context, budget: work.alerts.budget(now, this.alertSettings()) };
	}
	/**
	 * A live alert's reading of the table written, what it read counted
	 * toward the day's budget for alert checks; what it tells sent by the
	 * alarm, set for now.
	 */
	async recordLiveSeed(
		project: string,
		alertId: string,
		observingSince: number,
		seeding: LiveSeeding,
		now: number,
	): Promise<void> {
		const work = this.of(project);
		work.alerts.spend(now, seeding.read_bytes);
		const recorded = work.live.recordSeed(alertId, observingSince, seeding, {
			now,
			timezone: scheduleZone(this.alertVars().PROJECT_TIMEZONE),
		});
		if (recorded.republish) await this.published(project, now);
		await this.armAlerts(now);
	}

	// Subscriptions (API.md §5.40): kept beside what they send, the same alarm their schedule.
	/** What its subscriptions are kept by: the project's zone, and the cap. */
	private subscriptionSettings(): SubscriptionSettings {
		const vars = this.alertVars();
		return subscriptionSettingsOf(vars, scheduleZone(vars.PROJECT_TIMEZONE));
	}
	async createSubscription(project: string, input: NewSubscription) {
		const done = this.of(project).subscriptions.create(input, this.subscriptionSettings());
		await this.armAlerts(input.now);
		return done;
	}
	subscription(project: string, id: number, includeDeleted = false) {
		return this.of(project).subscriptions.get(id, includeDeleted);
	}
	async updateSubscription(project: string, id: number, change: SubscriptionChange) {
		const done = this.of(project).subscriptions.update(id, change, this.subscriptionSettings());
		await this.armAlerts(change.now);
		return done;
	}
	listSubscriptions(project: string, filter: SubscriptionFilter) {
		return this.of(project).subscriptions.list(filter);
	}
	subscriptionIdsOnInsight(project: string, insightId: number) {
		return this.of(project).subscriptions.idsOnInsight(insightId);
	}
	subscriptionDeliveries(project: string, id: number, query: DeliveryPageQuery) {
		return this.of(project).subscriptions.deliveries(id, query);
	}
	subscriptionDelivery(project: string, id: number, deliveryId: string) {
		return this.of(project).subscriptions.delivery(id, deliveryId);
	}
	admitSubscriptionTest(project: string, now: number) {
		return this.of(project).subscriptions.admitTest(now);
	}
	startSubscriptionDelivery(
		project: string,
		id: number,
		trigger: "manual" | "target_change",
		now: number,
	) {
		return this.of(project).subscriptions.startAsked(id, trigger, now);
	}
	abandonSubscriptionDelivery(
		project: string,
		instance: string,
		error: Record<string, unknown>,
		now: number,
	) {
		this.of(project).subscriptions.abandon(
			instance,
			error,
			now,
			this.subscriptionSettings().timezone,
		);
	}
	skipSubscriptionDelivery(
		project: string,
		id: number,
		trigger: "manual" | "target_change",
		error: Record<string, unknown>,
		now: number,
	) {
		return this.of(project).subscriptions.skipAsked(id, trigger, error, now);
	}
	beginSubscriptionDelivery(project: string, start: DeliveryStart) {
		return this.of(project).subscriptions.begin(start, this.subscriptionSettings());
	}
	subscriptionDeliveryWanted(project: string, id: number) {
		return this.of(project).subscriptions.wanted(id);
	}
	subscriptionAsks(project: string, id: number) {
		return this.of(project).subscriptions.asks(id);
	}
	async finishSubscriptionDelivery(
		project: string,
		instance: string,
		result: DeliveryResult,
		now: number,
	) {
		const done = this.of(project).subscriptions.finish(
			instance,
			result,
			now,
			this.subscriptionSettings(),
		);
		await this.armAlerts(now);
		return done;
	}

	/**
	 * The schedule's tick: old checks pruned once a day, the due alerts
	 * prepared and each started as a check, the next tick set. A check its
	 * Workflow would not start is tried again in a minute.
	 */
	override async alarm(): Promise<void> {
		const sql = this.sql;
		sql.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
		const project = sql
			.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'project'")
			.toArray()[0]?.value;
		if (project === undefined) return;
		const work = this.of(project);
		const now = Date.now();
		// Live alerts whose publishing failed, published again (API.md §5.29).
		if (work.live.unpublished()) await this.published(project, now);
		// The minute's judging: stops, and firings whose window has slid on.
		const timezone = scheduleZone(this.alertVars().PROJECT_TIMEZONE);
		work.live.judgeMinute({ now, timezone });
		// Their notices held past the budget told as one, and those no Worker sent, sent.
		work.live.tellHeld({ now, timezone });
		const queue = this.env.DESTINATIONS_QUEUE;
		await work.live.drain(
			now,
			queue ? (event) => queue.send({ kind: LIVE_NOTICE_MESSAGE, project, event }) : null,
		);
		work.live.upkeep(now);
		const checks = this.env.ALERT_CHECKS;
		// Their readings of the table, each a Workflow instance as an alert's check is.
		for (const seed of work.live.prepareSeeds(now, checks !== undefined)) {
			try {
				await checks?.create({
					id: seed.instance,
					params: { project, alertId: seed.alertId, due: seed.due, live: true },
				});
			} catch (error) {
				console.error(
					"live alert reading not started",
					seed.alertId,
					error instanceof Error ? error.message : "error",
				);
				work.live.seedNotStarted(seed.alertId, now);
			}
		}
		work.alerts.prune(now);
		for (const started of work.alerts.prepare(now, this.alertSettings(), checks !== undefined)) {
			try {
				await checks?.create({
					id: started.instance,
					params: { project, alertId: started.alertId, due: started.due },
				});
			} catch (error) {
				console.error(
					"alert check not started",
					started.alertId,
					error instanceof Error ? error.message : "error",
				);
				work.alerts.retryLater(started.alertId, started.instance, now);
			}
		}
		// Subscriptions (API.md §5.40): each due one a Workflow instance, started a hundred at a time.
		const deliveries = this.env.SUBSCRIPTION_DELIVERIES;
		work.subscriptions.prune(now);
		const due = work.subscriptions.prepare(now, deliveries !== undefined);
		for (let i = 0; i < due.length; i += 100) {
			const batch = due.slice(i, i + 100);
			try {
				// Idempotent where `create` is not: an instance already started is passed over.
				// oxlint-disable-next-line typescript/no-deprecated -- the array form, which passes over an id already started; the object form answers it as an error, a change to make with a deployment to check it on
				await deliveries?.createBatch(
					batch.map((one) => ({
						id: one.instance,
						params: {
							project,
							subscriptionId: one.subscriptionId,
							trigger: "scheduled" as const,
							scheduledAt: one.due,
						},
					})),
				);
			} catch (error) {
				console.error(
					"subscription deliveries not started",
					batch.length,
					error instanceof Error ? error.message : "error",
				);
				for (const one of batch)
					work.subscriptions.retryLater(one.subscriptionId, one.instance, now);
			}
		}
		await this.armAlerts(now);
	}

	// Safe to run again where the runtime cannot tell a call arrived: reads,
	// writes that set what they are given (a text tile, a tiles' order, a
	// synthetic collection's sessions, an agent alert's claim let go), and a
	// check's outcome and an abandoned delivery, each written once per
	// instance. Not creates (new ids), version bumps, what is counted or
	// admitted against a cap, nor writes that answer what they found before
	// (a second run's `before`, `created` or `deleted` would be wrong).
	static {
		/* oxlint-disable typescript/unbound-method -- retryable() is given the methods themselves and calls none of them */
		retryable(
			this.prototype.insight,
			this.prototype.listInsights,
			this.prototype.insightSearchRows,
			this.prototype.insightsById,
			this.prototype.insightsNamingAction,
			this.prototype.actionReferenceCounts,
			this.prototype.dashboard,
			this.prototype.listDashboards,
			this.prototype.dashboardSearchRows,
			this.prototype.dashboardsById,
			this.prototype.updateTextTile,
			this.prototype.reorderTiles,
			this.prototype.share,
			this.prototype.shared,
			this.prototype.sharePasswords,
			this.prototype.shareUnlocked,
			this.prototype.annotation,
			this.prototype.listAnnotations,
			this.prototype.link,
			this.prototype.linkByKey,
			this.prototype.listLinks,
			this.prototype.visibilityPrompt,
			this.prototype.listVisibilityPrompts,
			this.prototype.notebook,
			this.prototype.listNotebooks,
			this.prototype.notebookRevisions,
			this.prototype.notebookRevision,
			this.prototype.playlist,
			this.prototype.listPlaylists,
			this.prototype.playlistPins,
			this.prototype.syntheticSessions,
			this.prototype.keepSyntheticSessions,
			this.prototype.endpoint,
			this.prototype.listEndpoints,
			this.prototype.endpointVersions,
			this.prototype.releaseToolAlert,
			this.prototype.releaseToolRecovery,
			this.prototype.agentCalls,
			this.prototype.agentCallBreakdown,
			this.prototype.agentGaps,
			this.prototype.notePrincipal,
			this.prototype.principals,
			this.prototype.seedPrincipals,
			this.prototype.endpointUsage,
			this.prototype.endpointFailures,
			this.prototype.eventDefinitions,
			this.prototype.propertyDefinitions,
			this.prototype.skill,
			this.prototype.skillFile,
			this.prototype.listSkills,
			this.prototype.skillNames,
			this.prototype.skillVersions,
			this.prototype.fetchPrompt,
			this.prototype.listPrompts,
			this.prototype.promptVersions,
			this.prototype.alert,
			this.prototype.listAlerts,
			this.prototype.alertIdsOnInsight,
			this.prototype.alertCheckContext,
			this.prototype.recordAlertCheck,
			this.prototype.recordFailedAlertCheck,
			this.prototype.alertNotification,
			this.prototype.liveAlert,
			this.prototype.listLiveAlerts,
			this.prototype.liveReading,
			this.prototype.liveHourTargets,
			this.prototype.recordLiveDrift,
			this.prototype.liveDrifted,
			this.prototype.subscription,
			this.prototype.listSubscriptions,
			this.prototype.subscriptionIdsOnInsight,
			this.prototype.subscriptionDeliveries,
			this.prototype.subscriptionDelivery,
			this.prototype.abandonSubscriptionDelivery,
			this.prototype.subscriptionDeliveryWanted,
			this.prototype.subscriptionAsks,
		);
		/* oxlint-enable typescript/unbound-method */
	}
}

/**
 * What the object answers, typed: its stub types a row holding a question or
 * filters (`Record<string, unknown>`) as unserializable, and so its answer as
 * nothing at all.
 */
const answered = <T>(call: unknown) => call as Promise<T>;

/** A project's library object, as the API asks it. */
export function objectLibrary(namespace: DurableObjectNamespace<LibraryDO>, project: string) {
	const stub = () => namespace.getByName(`library:${project}`);
	return {
		createInsight: (input: NewInsight) =>
			answered<StoredInsight>(stub().createInsight(project, structuredClone(input))),
		insight: (ref: string, includeDeleted = false) =>
			answered<StoredInsight | null>(stub().insight(project, ref, includeDeleted)),
		updateInsight: (ref: string, change: InsightChange) =>
			answered<StoredInsight | null>(stub().updateInsight(project, ref, structuredClone(change))),
		listInsights: (query: Parameters<Library["listInsights"]>[0]) =>
			answered<{ insights: StoredInsight[]; has_more: boolean }>(
				stub().listInsights(project, structuredClone(query)),
			),
		insightSearchRows: (query: InsightListQuery) =>
			answered<InsightSearchRow[]>(stub().insightSearchRows(project, structuredClone(query))),
		insightsById: (ids: number[]) => answered<StoredInsight[]>(stub().insightsById(project, ids)),
		insightsNamingAction: (actionId: number) =>
			answered<StoredInsight[]>(stub().insightsNamingAction(project, actionId)),
		actionReferenceCounts: () =>
			answered<Record<number, number>>(stub().actionReferenceCounts(project)),
		dashboard: (id: number) => answered<DashboardView | null>(stub().dashboard(project, id)),
		listDashboards: (filter: DashboardFilter, limit: number, offset: number) =>
			answered<{ dashboards: StoredDashboard[]; has_more: boolean }>(
				stub().listDashboards(project, structuredClone(filter), limit, offset),
			),
		dashboardSearchRows: (filter: DashboardFilter) =>
			answered<DashboardSearchRow[]>(stub().dashboardSearchRows(project, structuredClone(filter))),
		dashboardsById: (ids: number[]) =>
			answered<StoredDashboard[]>(stub().dashboardsById(project, ids)),
		createDashboard: (input: NewDashboard) =>
			answered<DashboardOutcome>(stub().createDashboard(project, structuredClone(input))),
		updateDashboard: (id: number, change: DashboardChange) =>
			answered<DashboardOutcome | null>(
				stub().updateDashboard(project, id, structuredClone(change)),
			),
		createInsightTile: (dashboardId: number, input: NewInsightTile) =>
			answered<TileOutcome>(stub().createInsightTile(project, dashboardId, structuredClone(input))),
		createTextTile: (dashboardId: number, input: NewTextTile) =>
			answered<TileOutcome>(stub().createTextTile(project, dashboardId, structuredClone(input))),
		updateTextTile: (dashboardId: number, change: TextTileChange) =>
			answered<TileOutcome>(stub().updateTextTile(project, dashboardId, structuredClone(change))),
		deleteTile: (dashboardId: number, tileId: number) =>
			answered<Done>(stub().deleteTile(project, dashboardId, tileId)),
		moveTile: (dashboardId: number, toDashboardId: number, tileId: number) =>
			answered<DashboardOutcome>(stub().moveTile(project, dashboardId, toDashboardId, tileId)),
		copyTile: (dashboardId: number, fromDashboardId: number, tileId: number) =>
			answered<DashboardOutcome>(stub().copyTile(project, dashboardId, fromDashboardId, tileId)),
		reorderTiles: (dashboardId: number, order: number[], mode: ReorderLayout) =>
			answered<DashboardOutcome>(stub().reorderTiles(project, dashboardId, order, mode)),
		share: (kind: ShareKind, id: number) => answered<ShareView>(stub().share(project, kind, id)),
		changeShare: (kind: ShareKind, id: number, change: ShareChange, by: Writer) =>
			answered<Outcome<ShareChanged>>(
				stub().changeShare(project, kind, id, structuredClone(change), structuredClone(by)),
			),
		rotateShare: (kind: ShareKind, id: number, by: Writer) =>
			answered<Outcome<ShareChanged>>(stub().rotateShare(project, kind, id, structuredClone(by))),
		addSharePassword: (
			kind: ShareKind,
			id: number,
			password: { hash: string; note: string },
			by: Writer,
		) =>
			answered<Outcome<{ password: SharePasswordView; share: StoredShare }>>(
				stub().addSharePassword(project, kind, id, password, structuredClone(by)),
			),
		removeSharePassword: (kind: ShareKind, id: number, passwordId: number) =>
			answered<boolean>(stub().removeSharePassword(project, kind, id, passwordId)),
		shared: (token: string) => answered<SharedObject | null>(stub().shared(project, token)),
		sharePasswords: (token: string) =>
			answered<{ share: StoredShare; hashes: Array<{ id: number; hash: string }> } | null>(
				stub().sharePasswords(project, token),
			),
		openShareSession: (token: string, passwordId: number, sessionHash: string, now: number) =>
			answered<{ expires_at: number } | null>(
				stub().openShareSession(project, token, passwordId, sessionHash, now),
			),
		shareUnlocked: (shareId: number, sessionHash: string, now: number) =>
			answered<boolean>(stub().shareUnlocked(project, shareId, sessionHash, now)),
		createLink: (input: NewLink) =>
			answered<LinkOutcome>(stub().createLink(project, structuredClone(input))),
		link: (id: string) => answered<StoredLink | null>(stub().link(project, id)),
		linkByKey: (key: string) => answered<StoredLink | null>(stub().linkByKey(project, key)),
		updateLink: (id: string, change: LinkChange) =>
			answered<LinkChanged | null>(stub().updateLink(project, id, structuredClone(change))),
		listLinks: (query: LinkQuery) =>
			answered<{ links: StoredLink[]; has_more: boolean }>(
				stub().listLinks(project, structuredClone(query)),
			),
		createVisibilityPrompt: (input: NewVisibilityPrompt) =>
			answered<VisibilityPromptOutcome>(
				stub().createVisibilityPrompt(project, structuredClone(input)),
			),
		visibilityPrompt: (id: string) =>
			answered<StoredVisibilityPrompt | null>(stub().visibilityPrompt(project, id)),
		updateVisibilityPrompt: (id: string, change: VisibilityPromptChange) =>
			answered<VisibilityPromptOutcome | null>(
				stub().updateVisibilityPrompt(project, id, structuredClone(change)),
			),
		listVisibilityPrompts: (archived?: boolean) =>
			answered<StoredVisibilityPrompt[]>(stub().listVisibilityPrompts(project, archived)),
		createAnnotation: (input: NewAnnotation) =>
			answered<AnnotationOutcome>(stub().createAnnotation(project, structuredClone(input))),
		annotation: (id: number) => answered<StoredAnnotation | null>(stub().annotation(project, id)),
		updateAnnotation: (id: number, change: AnnotationChange) =>
			answered<AnnotationOutcome | null>(
				stub().updateAnnotation(project, id, structuredClone(change)),
			),
		listAnnotations: (query: AnnotationQuery) =>
			answered<Outcome<{ annotations: StoredAnnotation[]; has_more: boolean }>>(
				stub().listAnnotations(project, structuredClone(query)),
			),
		createNotebook: (input: NewNotebook) =>
			answered<Outcome<{ notebook: StoredNotebook }>>(
				stub().createNotebook(project, structuredClone(input)),
			),
		notebook: (shortId: string) =>
			answered<StoredNotebook | null>(stub().notebook(project, shortId)),
		updateNotebook: (shortId: string, change: NotebookChange) =>
			answered<Outcome<{ notebook: StoredNotebook }> | null>(
				stub().updateNotebook(project, shortId, structuredClone(change)),
			),
		listNotebooks: (query: NotebookQuery) =>
			answered<{ notebooks: NotebookSummary[]; next: NotebookAfter | null }>(
				stub().listNotebooks(project, structuredClone(query)),
			),
		notebookRevisions: (shortId: string) =>
			answered<NotebookRevision[] | null>(stub().notebookRevisions(project, shortId)),
		notebookRevision: (shortId: string, version: number) =>
			answered<NotebookRevision | null>(stub().notebookRevision(project, shortId, version)),
		createPlaylist: (input: NewPlaylist) =>
			answered<StoredPlaylist>(stub().createPlaylist(project, structuredClone(input))),
		playlist: (shortId: string, now: number) =>
			answered<StoredPlaylist | null>(stub().playlist(project, shortId, now)),
		updatePlaylist: (shortId: string, change: PlaylistChange) =>
			answered<Outcome<{ playlist: StoredPlaylist }> | null>(
				stub().updatePlaylist(project, shortId, structuredClone(change)),
			),
		listPlaylists: (query: PlaylistQuery) =>
			answered<{ playlists: StoredPlaylist[]; has_more: boolean; next: PlaylistAfter | null }>(
				stub().listPlaylists(project, structuredClone(query)),
			),
		pinRecordings: (shortId: string, pins: Pin[], now: number) =>
			answered<Outcome<{ added: number }> | null>(
				stub().pinRecordings(project, shortId, structuredClone(pins), now),
			),
		unpinRecordings: (shortId: string, sessionIds: string[], single: boolean) =>
			answered<Outcome<{ deleted: number }> | null>(
				stub().unpinRecordings(project, shortId, sessionIds, single),
			),
		playlistPins: (shortId: string) =>
			answered<PinnedItem[] | null>(stub().playlistPins(project, shortId)),
		syntheticSessions: (shortId: string, now: number) =>
			answered<string[] | null>(stub().syntheticSessions(project, shortId, now)),
		keepSyntheticSessions: async (shortId: string, sessionIds: string[], now: number) => {
			await stub().keepSyntheticSessions(project, shortId, sessionIds, now);
		},
		createEndpoint: (input: NewEndpoint) =>
			answered<Outcome<EndpointView>>(stub().createEndpoint(project, structuredClone(input))),
		endpoint: (name: string, version?: number) =>
			answered<{ endpoint: StoredEndpoint; version: StoredEndpointVersion | null } | null>(
				stub().endpoint(project, name, version),
			),
		listEndpoints: (filter: EndpointFilter) =>
			answered<{ endpoints: EndpointView[]; has_more: boolean }>(
				stub().listEndpoints(project, structuredClone(filter)),
			),
		endpointVersions: (name: string, limit: number, offset: number) =>
			answered<{
				endpoint: StoredEndpoint;
				versions: StoredEndpointVersion[];
				has_more: boolean;
			} | null>(stub().endpointVersions(project, name, limit, offset)),
		updateEndpoint: (name: string, change: EndpointChange) =>
			answered<Outcome<EndpointChanged> | null>(
				stub().updateEndpoint(project, name, structuredClone(change)),
			),
		deleteEndpoint: (name: string, now: number) =>
			answered<boolean>(stub().deleteEndpoint(project, name, now)),
		recordEndpointRun: async (run: RunRecord) => {
			await stub().recordEndpointRun(project, structuredClone(run));
		},
		endpointUsage: (query: UsageQuery) =>
			answered<UsageRow[]>(stub().endpointUsage(project, structuredClone(query))),
		/**
		 * The calls among them that claimed their tool's alert or its recovery,
		 * to be told; a failure claims only once `failuresToTell` of its tool's
		 * failed in 30 minutes. An object deployed before recoveries answers
		 * the failures alone, read as such.
		 */
		recordAgentCalls: async (calls: AgentCall[], failuresToTell = 1): Promise<ToldCalls> => {
			const told = await answered<ToldCalls | AgentCall[]>(
				stub().recordAgentCalls(project, structuredClone(calls), failuresToTell),
			);
			return Array.isArray(told) ? { failed: told, recovered: [] } : told;
		},
		releaseToolAlert: async (tool: string, at: number) => {
			await stub().releaseToolAlert(project, tool, at);
		},
		/** A recovery's claim given back, where telling of it failed. */
		releaseToolRecovery: async (tool: string, at: number) => {
			await stub().releaseToolRecovery(project, tool, at);
		},
		agentCalls: (query: AgentCallQuery) =>
			answered<{ calls: StoredAgentCall[]; has_more: boolean }>(
				stub().agentCalls(project, structuredClone(query)),
			),
		agentCallBreakdown: (by: AgentCallBreakdown, query: AgentCallQuery) =>
			answered<AgentCallGroup[]>(stub().agentCallBreakdown(project, by, structuredClone(query))),
		reportAgentGap: (gap: NewAgentGap) =>
			answered<StoredAgentGap | { retry_after: number }>(
				stub().reportAgentGap(project, structuredClone(gap)),
			),
		agentGaps: (query: AgentGapQuery) =>
			answered<{ gaps: StoredAgentGap[]; has_more: boolean }>(
				stub().agentGaps(project, structuredClone(query)),
			),
		/** A principal seen writing: its label kept, unless a later one is (§5.51). */
		notePrincipal: async (id: string, label: string, at: number) => {
			await stub().notePrincipal(project, id, label, at);
		},
		principals: (ids: string[]) => answered<PrincipalsFound>(stub().principals(project, ids)),
		/** The activity record's principals kept where the directory has none, once; then the ids asked. */
		seedPrincipals: (found: Principal[], at: number, ids: string[]) =>
			answered<PrincipalsFound>(stub().seedPrincipals(project, structuredClone(found), at, ids)),
		endpointFailures: (name: string, query: FailureQuery) =>
			answered<StoredFailure[] | null>(
				stub().endpointFailures(project, name, structuredClone(query)),
			),
		eventDefinitions: () => answered<StoredEventDefinition[]>(stub().eventDefinitions(project)),
		writeEventDefinition: (name: string, change: EventDefinitionChange) =>
			answered<EventDefinitionOutcome>(
				stub().writeEventDefinition(project, name, structuredClone(change)),
			),
		forgetEventDefinition: (name: string) =>
			answered<StoredEventDefinition | null>(stub().forgetEventDefinition(project, name)),
		propertyDefinitions: (owner: PropertyOwner) =>
			answered<StoredPropertyDefinition[]>(
				stub().propertyDefinitions(project, structuredClone(owner)),
			),
		writePropertyDefinition: (
			owner: PropertyOwner,
			name: string,
			change: PropertyDefinitionChange,
		) =>
			answered<PropertyDefinitionOutcome>(
				stub().writePropertyDefinition(
					project,
					structuredClone(owner),
					name,
					structuredClone(change),
				),
			),
		forgetPropertyDefinition: (owner: PropertyOwner, name: string) =>
			answered<StoredPropertyDefinition | null>(
				stub().forgetPropertyDefinition(project, structuredClone(owner), name),
			),
		createSkill: (input: NewSkill) =>
			answered<Outcome<StoredSkill>>(stub().createSkill(project, structuredClone(input))),
		skill: (name: string, version?: number) =>
			answered<{ skill: StoredSkill } | { versions: number[] } | null>(
				stub().skill(project, name, version),
			),
		skillFile: (name: string, path: string, version?: number) =>
			answered<
				| { version: number; file: (SkillFileManifest & { content: string }) | null }
				| { versions: number[] }
				| null
			>(stub().skillFile(project, name, path, version)),
		listSkills: (query: SkillListQuery) =>
			answered<{ skills: SkillVersionView[]; has_more: boolean }>(
				stub().listSkills(project, structuredClone(query)),
			),
		skillNames: (most: number) => answered<string[]>(stub().skillNames(project, most)),
		skillVersions: (
			name: string,
			page: { limit: number; offset?: number; before_version?: number },
		) =>
			answered<{ versions: SkillVersionSummary[]; has_more: boolean } | null>(
				stub().skillVersions(project, name, structuredClone(page)),
			),
		publishSkill: (name: string, change: SkillPublish) =>
			answered<Outcome<StoredSkill> | null>(
				stub().publishSkill(project, name, structuredClone(change)),
			),
		createSkillFile: (name: string, file: SkillFileInput, write: SkillFileWrite) =>
			answered<Outcome<StoredSkill> | null>(
				stub().createSkillFile(project, name, structuredClone(file), structuredClone(write)),
			),
		deleteSkillFile: (name: string, path: string, write: SkillFileWrite) =>
			answered<Outcome<StoredSkill> | null>(
				stub().deleteSkillFile(project, name, path, structuredClone(write)),
			),
		renameSkillFile: (name: string, oldPath: string, newPath: string, write: SkillFileWrite) =>
			answered<Outcome<StoredSkill> | null>(
				stub().renameSkillFile(project, name, oldPath, newPath, structuredClone(write)),
			),
		archiveSkill: (name: string, now: number) =>
			answered<number[] | null>(stub().archiveSkill(project, name, now)),
		duplicateSkill: (name: string, newName: string, writer: SkillWriter) =>
			answered<Outcome<StoredSkill> | null>(
				stub().duplicateSkill(project, name, newName, structuredClone(writer)),
			),
		renameSkill: (name: string, newName: string, now: number) =>
			answered<Outcome<StoredSkill> | null>(stub().renameSkill(project, name, newName, now)),
		createPrompt: (input: NewPrompt) =>
			answered<Outcome<StoredPrompt>>(stub().createPrompt(project, structuredClone(input))),
		fetchPrompt: (
			segment: string,
			selector: { version?: number; label?: string },
			resolve: boolean,
		) =>
			answered<
				| { prompt: FetchedPrompt }
				| { missing: "id" | "version" }
				| { unresolvable: ReferenceProblem }
			>(stub().fetchPrompt(project, segment, structuredClone(selector), resolve)),
		listPrompts: (query: PromptListQuery) =>
			answered<{ prompts: PromptListRow[]; count: number } | { unresolvable: ReferenceProblem }>(
				stub().listPrompts(project, structuredClone(query)),
			),
		promptVersions: (name: string, query: Parameters<Prompts["versions"]>[1]) =>
			answered<{
				prompt: StoredPrompt;
				versions: PromptVersionSummary[];
				has_more: boolean;
				labels: StoredPromptLabel[];
				referenced_by: PromptReferencedBy[];
			} | null>(stub().promptVersions(project, name, structuredClone(query))),
		publishPrompt: (segment: string, change: PromptPublish) =>
			answered<Outcome<StoredPrompt> | null>(
				stub().publishPrompt(project, segment, structuredClone(change)),
			),
		archivePrompt: (name: string, now: number) =>
			answered<Outcome<number[]> | null>(stub().archivePrompt(project, name, now)),
		duplicatePrompt: (name: string, newName: string, writer: Writer) =>
			answered<Outcome<StoredPrompt> | null>(
				stub().duplicatePrompt(project, name, newName, structuredClone(writer)),
			),
		setPromptLabel: (name: string, label: string, version: number, writer: Writer) =>
			answered<
				Outcome<{ label: StoredPromptLabel; previous_version: number | null; created: boolean }>
			>(stub().setPromptLabel(project, name, label, version, structuredClone(writer))),
		removePromptLabel: (name: string, label: string) =>
			answered<Outcome<true>>(stub().removePromptLabel(project, name, label)),
		createAlert: (input: NewAlert) =>
			answered<AlertOutcome>(stub().createAlert(project, structuredClone(input))),
		alert: (id: string, query?: ChecksQuery) =>
			answered<AlertView | null>(stub().alert(project, id, query)),
		updateAlert: (id: string, change: AlertChange) =>
			answered<AlertOutcome | null>(stub().updateAlert(project, id, structuredClone(change))),
		deleteAlert: (id: string) => answered<boolean>(stub().deleteAlert(project, id)),
		listAlerts: (filter: AlertFilter) =>
			answered<AlertView[]>(stub().listAlerts(project, structuredClone(filter))),
		alertIdsOnInsight: (insightId: number) =>
			answered<string[]>(stub().alertIdsOnInsight(project, insightId)),
		admitAlertTestDelivery: (now: number) =>
			answered<{ admitted: true } | { retryAt: number }>(
				stub().admitAlertTestDelivery(project, now),
			),
		alertCheckContext: (alertId: string) =>
			answered<AlertCheckContext | null>(stub().alertCheckContext(project, alertId)),
		recordAlertCheck: (
			alertId: string,
			instance: string,
			fingerprint: string,
			outcome: CheckOutcome,
			now: number,
		) =>
			answered<RecordedCheck>(
				stub().recordAlertCheck(
					project,
					alertId,
					instance,
					fingerprint,
					structuredClone(outcome),
					now,
				),
			),
		recordFailedAlertCheck: (
			alertId: string,
			instance: string,
			fingerprint: string | null,
			error: CheckError,
			now: number,
		) =>
			answered<RecordedCheck>(
				stub().recordFailedAlertCheck(project, alertId, instance, fingerprint, error, now),
			),
		alertNotification: (checkId: string) =>
			answered<AlertEvent | null>(stub().alertNotification(project, checkId)),
		recordAlertDelivery: (checkId: string, targets: ActiveAlertDestination[], now: number) =>
			answered<boolean>(stub().recordAlertDelivery(project, checkId, targets, now)),
		createLiveAlert: (input: NewLiveAlert) =>
			answered<LiveAlertOutcome>(stub().createLiveAlert(project, structuredClone(input))),
		liveAlert: (id: string) => answered<LiveAlertView | null>(stub().liveAlert(project, id)),
		updateLiveAlert: (id: string, change: LiveAlertChange) =>
			answered<LiveAlertOutcome | null>(
				stub().updateLiveAlert(project, id, structuredClone(change)),
			),
		deleteLiveAlert: (id: string, now: number) =>
			answered<boolean>(stub().deleteLiveAlert(project, id, now)),
		listLiveAlerts: (filter: { created_by?: string } = {}) =>
			answered<LiveAlertView[]>(stub().listLiveAlerts(project, structuredClone(filter))),
		liveReading: (id: string, now: number) =>
			answered<LiveReading | null>(stub().liveReading(project, id, now)),
		liveHourTargets: (hour: number) =>
			answered<LiveHourTarget[]>(stub().liveHourTargets(project, hour)),
		recordLiveDrift: (
			hour: number,
			checked: Array<{
				alert_id: string;
				live: number;
				stored: number | null;
				error: string | null;
			}>,
			now: number,
		) => answered<undefined>(stub().recordLiveDrift(project, hour, structuredClone(checked), now)),
		liveDrifted: () => answered<LiveDrifted[]>(stub().liveDrifted(project)),
		observeLive: (matched: LiveMatched[], now: number) =>
			answered<LiveNotice[]>(stub().observeLive(project, structuredClone(matched), now)),
		liveNoticesSent: (ids: string[], now: number) =>
			answered<undefined>(stub().liveNoticesSent(project, structuredClone(ids), now)),
		liveSeedContext: (alertId: string, now: number) =>
			answered<(LiveSeedContext & { budget: CheckBudget }) | null>(
				stub().liveSeedContext(project, alertId, now),
			),
		recordLiveSeed: (alertId: string, observingSince: number, seeding: LiveSeeding, now: number) =>
			answered<undefined>(
				stub().recordLiveSeed(project, alertId, observingSince, structuredClone(seeding), now),
			),
		createSubscription: (input: NewSubscription) =>
			answered<SubscriptionOutcome>(stub().createSubscription(project, structuredClone(input))),
		subscription: (id: number, includeDeleted = false) =>
			answered<SubscriptionView | null>(stub().subscription(project, id, includeDeleted)),
		updateSubscription: (id: number, change: SubscriptionChange) =>
			answered<SubscriptionOutcome | null>(
				stub().updateSubscription(project, id, structuredClone(change)),
			),
		listSubscriptions: (filter: SubscriptionFilter) =>
			answered<SubscriptionView[]>(stub().listSubscriptions(project, structuredClone(filter))),
		subscriptionIdsOnInsight: (insightId: number) =>
			answered<number[]>(stub().subscriptionIdsOnInsight(project, insightId)),
		subscriptionDeliveries: (id: number, query: DeliveryPageQuery) =>
			answered<{ deliveries: StoredDelivery[]; has_more: boolean }>(
				stub().subscriptionDeliveries(project, id, structuredClone(query)),
			),
		subscriptionDelivery: (id: number, deliveryId: string) =>
			answered<StoredDelivery | null>(stub().subscriptionDelivery(project, id, deliveryId)),
		admitSubscriptionTest: (now: number) =>
			answered<{ admitted: true } | { retryAt: number }>(
				stub().admitSubscriptionTest(project, now),
			),
		startSubscriptionDelivery: (id: number, trigger: "manual" | "target_change", now: number) =>
			answered<Outcome<DeliveryStarted>>(
				stub().startSubscriptionDelivery(project, id, trigger, now),
			),
		abandonSubscriptionDelivery: async (
			instance: string,
			error: Record<string, unknown>,
			now: number,
		) => {
			await stub().abandonSubscriptionDelivery(project, instance, structuredClone(error), now);
		},
		skipSubscriptionDelivery: (
			id: number,
			trigger: "manual" | "target_change",
			error: Record<string, unknown>,
			now: number,
		) =>
			answered<string | null>(
				stub().skipSubscriptionDelivery(project, id, trigger, structuredClone(error), now),
			),
		beginSubscriptionDelivery: (start: DeliveryStart) =>
			answered<DeliveryBegun>(stub().beginSubscriptionDelivery(project, structuredClone(start))),
		subscriptionDeliveryWanted: (id: number) =>
			answered<boolean>(stub().subscriptionDeliveryWanted(project, id)),
		subscriptionAsks: (id: number) =>
			answered<
				Array<{
					question: Record<string, unknown>;
					dashboard_filters: Record<string, unknown> | null;
					tile_filters: Record<string, unknown> | null;
				}>
			>(stub().subscriptionAsks(project, id)),
		finishSubscriptionDelivery: (instance: string, result: DeliveryResult, now: number) =>
			answered<boolean>(
				stub().finishSubscriptionDelivery(project, instance, structuredClone(result), now),
			),
	};
}

export type LibraryClient = ReturnType<typeof objectLibrary>;
