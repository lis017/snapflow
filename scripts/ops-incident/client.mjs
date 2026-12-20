export class AtlassianResponse extends Error {
  constructor(status) {
    super('Atlassian HTTP ' + status);
    this.status = status;
  }
}

export function atlassian(base, headers = {}) {
  async function request(method, path, data) {
    const response = await fetch(new URL(path, base), {
      method, redirect:'error', signal:AbortSignal.timeout(5000),
      headers: { accept:'application/json', ...headers, ...(data ? {'content-type':'application/json'} : {}) },
      body: data ? JSON.stringify(data) : undefined,
    });
    if (!response.ok) throw new AtlassianResponse(response.status);
    return response.json();
  }
  return {
    create: (incident) => request('POST','/rest/api/3/issue',{fields:{
      project:{ key:incident.project }, issuetype:{ id:incident.issueType },
      summary:'SnapFlow incident ' + incident.code, labels:[marker(incident.id)],
    }}),
    search: incident => request('POST','/rest/api/3/search/jql',{
      jql:'project = "' + incident.project + '" AND labels = "' + marker(incident.id) + '"',
      fields:['key'], maxResults:2,
    }),
    page: id => request('GET','/wiki/api/v2/pages/' + id + '?body-format=storage'),
    update: (page, value) => request('PUT','/wiki/api/v2/pages/' + page.id,{
      id:page.id, status:'current', title:page.title, version:{number:page.version.number+1},
      body:{representation:'storage',value},
    }),
  };
}

export const marker = id => 'snapflow-incident-' + id;
export const link = (id,key) => '<p>' + marker(id) + ': <a href="/browse/' + key + '">' + key + '</a></p>';
