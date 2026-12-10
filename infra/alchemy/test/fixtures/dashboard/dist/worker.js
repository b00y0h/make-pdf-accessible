// Stand-in for the dashboard's OpenNext bundle in offline plans (scripts/plan-offline.sh).
export default {
  fetch() {
    return new Response('dashboard fixture');
  },
};
