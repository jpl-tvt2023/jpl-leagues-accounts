"use client";

import type { ReactNode } from "react";
import { useLeague } from "@/lib/league-context";
import { formatLakhs } from "@/lib/format/currency";
import { ROLES, ROLE_LABELS } from "@/lib/sports/cricket/squad-rules";
import { formatIst } from "@/lib/sports/cricket/sheets/ist";
import { formatCaps } from "@/lib/sports/registry";
import { CricketShell, Card } from "../_components/CricketShell";
import { useCricketLeague } from "../_components/useCricketLeague";

function Section({ n, title, children }: { n: string; title: string; children: ReactNode }) {
  return (
    <Card>
      <h2 className="mb-2 font-semibold text-white">
        {n}. {title}
      </h2>
      <div className="space-y-2 text-sm leading-relaxed text-gray-300">{children}</div>
    </Card>
  );
}

/** The league's rules, filled in from its own settings so they can never disagree with the code. */
export default function CricketRulesPage() {
  const { league } = useLeague();
  const { data, error } = useCricketLeague(league.slug);
  const c = data?.config;
  const r = c?.squadRules;
  // The player auction's Right to Match, when it gives cards (a league carried on from last season).
  const rtm = data?.auctionSessions.find((x) => x.type === "player" && x.rtm)?.rtm ?? null;
  // Auction 2, when the admin has set one up: releases, then replacements, before the first match.
  const auction2 = data?.auctionSessions.find((x) => x.round === 2)?.releases ?? null;
  // Sections are lettered in order, skipping the ones this league doesn't have.
  const order = ["league", "money", ...(c?.franchiseAuctionEnabled ? ["franchise"] : []), "auction", ...(rtm ? ["rtm"] : []), ...(auction2 ? ["auction2"] : []), "squad", "scoring"];
  const n = (key: string) => String.fromCharCode(65 + order.indexOf(key));

  return (
    <CricketShell currentPage="rules" title="Rules" subtitle={data && `${formatCaps(league.format).label} · ${data.tournament.name}`} loading={!data} error={error}>
      {data && c && r && (
        <div className="space-y-4">
          <Section n={n("league")} title="The league">
            <p>
              Each manager builds a squad of real {data.tournament.name} players in a live auction. Every player in your squad
              scores their fantasy points from every match of the tournament; your total is the sum. The highest total at the
              end wins. There are no captains, no transfers and no weekly line-ups — once the auction ends, your squad is final
              {auction2 ? " (apart from Auction 2, below)" : ""}.
            </p>
          </Section>

          <Section n={n("money")} title="Money">
            <p>
              {c.carriedOverAt ? (
                <>
                  This league carried on from a previous season: each team keeps the players it retained, and starts with the
                  purse it had left plus a <strong className="text-white">{formatLakhs(c.carryOverTopUp)}</strong> top-up.
                  Retained players count towards your squad.
                </>
              ) : (
                <>
                  Every team starts with a purse of <strong className="text-white">{formatLakhs(c.purse)}</strong>.
                </>
              )}
              {c.franchiseAuctionEnabled && " Franchises and players are paid for from the same purse."} You must always keep
              enough to complete your minimum squad at the cheapest base price, so a bid that would leave too little is refused.
            </p>
            <p>
              Bids go up in steps: +₹5 L below ₹1 Cr, +₹10 L up to ₹2 Cr, +₹20 L up to ₹5 Cr, and +₹25 L above that.
            </p>
          </Section>

          {c.franchiseAuctionEnabled && (
            <Section n={n("franchise")} title="Franchise auction">
              <p>Before the player auction, each manager buys one franchise. Each franchise has one owner.</p>
              <p>
                Managers take turns to nominate a franchise, and the nominator opens the bidding. A franchise opens at its base
                price or at the average price paid for franchises so far, whichever is higher — so waiting until the end is no
                bargain. If your nomination timer runs out, a franchise you can afford is nominated for you and you open the bidding.
              </p>
              <p>
                Your team takes your franchise&apos;s name, and players from your franchise score{" "}
                <strong className="text-white">{c.franchiseBoostPercent}% extra</strong> (on all their points, minus points
                included).
              </p>
            </Section>
          )}

          <Section n={n("auction")} title={c.franchiseAuctionEnabled ? "Player auction" : "The auction"}>
            <p>
              Managers take turns to nominate a player, who opens at their base price with the nominator as first bidder. Each bid
              resets a short timer; when it runs out, the highest bidder buys the player.
            </p>
            <p>
              If your nomination timer runs out, the first affordable player on your wishlist is nominated for you. If there
              isn&apos;t one, you get a penalty slot — one fewer player your squad can hold, and complete one short if that takes it
              below the minimum — which you can clear straight away for{" "}
              <strong className="text-white">{formatLakhs(c.penaltyRedeemPrice)}</strong>.
            </p>
          </Section>

          {rtm && (
            <Section n={n("rtm")} title="Right to Match (RTM)">
              <p>
                A team may win back a player it released last season. When bidding on him ends and another team has the top bid, the
                team that released him can use an RTM card to <strong className="text-white">match</strong> that bid. Every team has{" "}
                <strong className="text-white">
                  {rtm.cards} RTM card{rtm.cards === 1 ? "" : "s"}
                </strong>
                ; a card is used {rtm.cardUse === "match" ? "as soon as the team says Match, even if the final raise then takes him away" : "only when the team gets the player"}.
              </p>
              <p>
                {rtm.finalRaise ? (
                  <>
                    After a Match, the highest bidder gets <strong className="text-white">one final raise</strong>. If the team can pay
                    it, it may match again and buy him at the raise; if it can&apos;t or doesn&apos;t, the raiser buys him. With no raise,
                    the team buys him at the price it matched.
                  </>
                ) : (
                  <>A Match buys him at once, at the winning bid.</>
                )}
              </p>
              <p>
                The team has {rtm.seconds} seconds to decide{rtm.finalRaise && `, and again after a final raise; the highest bidder has ${rtm.raiseSeconds} seconds for the raise`}. If time
                runs out the team lets him go{rtm.finalRaise && ", and a raise not made means the team gets him"}. There&apos;s no RTM when the
                team already has the top bid, has no card left, or couldn&apos;t pay and still complete its squad.
              </p>
            </Section>
          )}

          {auction2 && (
            <Section n={n("auction2")} title="Auction 2">
              <p>
                Before the season&apos;s first match there is one more player auction, for players who are ruled out or won&apos;t play.{" "}
                {auction2.maxReleases === 0 ? (
                  <>It takes no releases: it&apos;s for the players nobody owns.</>
                ) : (
                  <>
                    Until it starts{auction2.closeAt ? ` — or the release deadline, ${formatIst(new Date(auction2.closeAt))} IST, if that comes first` : ""}, each team
                    may release up to <strong className="text-white">{auction2.maxReleases}</strong> of its players. Each gives back{" "}
                    <strong className="text-white">{auction2.refundPercent === 100 ? "the full price paid" : `${auction2.refundPercent}% of the price paid`}</strong>{" "}
                    (for a retained player, of his recorded price), in whole lakhs. Your marks are yours alone until the releases are confirmed.
                  </>
                )}
              </p>
              <p>
                Released players go back into the pool: any team may buy them, including the team that let them go. Auction 2 then runs like the
                auction above{rtm ? ", without the Right to Match" : ""}. Once it ends, squads are final.
              </p>
            </Section>
          )}

          <Section n={n("squad")} title="Squad">
            <p>
              Squads have <strong className="text-white">{r.minSize === r.maxSize ? r.minSize : `${r.minSize} to ${r.maxSize}`}</strong> players:
            </p>
            <ul className="list-inside list-disc">
              {ROLES.every((role) => r.roleMin[role] === 0 && r.roleMax[role] === null) ? (
                <li>Any mix of batters, bowlers, all-rounders and wicketkeepers</li>
              ) : (
                ROLES.filter((role) => r.roleMin[role] > 0 || r.roleMax[role] !== null).map((role) => (
                  <li key={role}>
                    {ROLE_LABELS[role]}s: {r.roleMin[role] > 0 && `at least ${r.roleMin[role]}`}
                    {r.roleMin[role] > 0 && r.roleMax[role] !== null && ", "}
                    {r.roleMax[role] !== null && `at most ${r.roleMax[role]}`}
                  </li>
                ))
              )}
              {r.maxPerRealTeam !== null && <li>At most {r.maxPerRealTeam} players from one team</li>}
              {r.maxOverseas !== null && <li>At most {r.maxOverseas} overseas players</li>}
            </ul>
          </Section>

          <Section n={n("scoring")} title="Scoring and the table">
            <p>
              Points come from each match&apos;s official fantasy scores, uploaded after the match. The table updates as soon as a
              match is uploaded. Abandoned matches don&apos;t count.
            </p>
            <p>
              Teams level on points are separated by{c.franchiseAuctionEnabled ? " synergy (franchise boost) points, then by" : ""} the
              team&apos;s highest-scoring player, then by the purse left. The league ends when every match has been scored.
            </p>
          </Section>
        </div>
      )}
    </CricketShell>
  );
}
