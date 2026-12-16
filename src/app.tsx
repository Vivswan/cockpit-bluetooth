import { Card, CardBody, CardTitle } from "@patternfly/react-core/dist/esm/components/Card/index.js";
import { Page, PageSection } from "@patternfly/react-core/dist/esm/components/Page/index.js";
import cockpit from "cockpit";
import { EmptyStatePanel } from "cockpit-components-empty-state";
import type { JSX } from "react";

const _ = cockpit.gettext;

export const App = (): JSX.Element => (
    <Page className="pf-m-no-sidebar">
        <PageSection hasBodyWrapper={false}>
            <Card className="ct-card">
                <CardTitle component="h1">{_("Bluetooth")}</CardTitle>
                <CardBody>
                    <EmptyStatePanel title={_("Nothing here yet")} headingLevel="h2" />
                </CardBody>
            </Card>
        </PageSection>
    </Page>
);
