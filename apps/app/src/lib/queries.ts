import { queryOptions } from "@tanstack/react-query";

import { agentsConnected, ask, discover, eventsToday, noWayIn, type Question } from "./api.ts";

/** What the deployment has: read once a session, as it changes with a deploy. */
export const discovery = () =>
	queryOptions({
		queryKey: ["discovery"],
		queryFn: ({ signal }) => discover(signal),
		staleTime: 10 * 60_000,
	});

/**
 * A question's answer. The API caches answers for the roll, five minutes,
 * so asking sooner reads the same answer.
 */
export const answer = <Q extends Question>(project: string, question: Q) =>
	queryOptions({
		queryKey: ["answer", project, question],
		queryFn: ({ signal }) => ask(project, question, signal),
		staleTime: 5 * 60_000,
	});

/** Whether the person has no way to sign in again: asked again on coming back to the page. */
export const waysIn = () =>
	queryOptions({
		queryKey: ["no-way-in"],
		queryFn: ({ signal }) => noWayIn(signal),
		staleTime: 0,
	});

/** How many agents the person has connected: asked again while the first steps wait for one. */
export const agents = () =>
	queryOptions({
		queryKey: ["agents"],
		queryFn: ({ signal }) => agentsConnected(signal),
		staleTime: 0,
	});

/** Whether the project has had an event, ever: of every kind, by week, from its first. */
export const everSent = (project: string) =>
	queryOptions({
		...answer(project, {
			kind: "trend",
			series: [{ event: null, math: "total" }],
			interval: "week",
			window: { from: "all" },
		}),
		select: (data) => (data.results?.series[0]?.total ?? 0) > 0,
	});

/** The project's events today, as its ingest counts them: asked again while the first steps wait. */
export const today = (project: string) =>
	queryOptions({
		queryKey: ["events-today", project],
		queryFn: ({ signal }) => eventsToday(project, signal),
		staleTime: 0,
	});
