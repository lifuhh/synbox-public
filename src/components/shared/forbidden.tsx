import { DocScroll } from '@/components/shared/doc-scroll'
import { StatusPage } from '@/components/shared/status-page'

// What someone without access sees on an admin-only page, whose loading screen hands over a document that scrolls
// as a whole: DocScroll takes it on, and gives it back on the way out
const Forbidden = () => (
  <StatusPage title='Access Forbidden' line='Sign in with an admin account'>
    <title>Access Forbidden · Synbox</title>
    <DocScroll />
  </StatusPage>
)

export default Forbidden
