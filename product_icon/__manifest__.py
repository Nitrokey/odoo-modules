###############################################################################
#
#    Trey, Kilobytes de Soluciones
#    Copyright (C) 2021-Today Trey, Kilobytes de Soluciones <www.trey.es>
#
#    This program is free software: you can redistribute it and/or modify
#    it under the terms of the GNU Affero General Public License as
#    published by the Free Software Foundation, either version 3 of the
#    License, or (at your option) any later version.
#
#    This program is distributed in the hope that it will be useful,
#    but WITHOUT ANY WARRANTY; without even the implied warranty of
#    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
#    GNU Affero General Public License for more details.
#
#    You should have received a copy of the GNU Affero General Public License
#    along with this program.  If not, see <http://www.gnu.org/licenses/>.
#
###############################################################################
{
    "name": "Product icon",
    "summary": "Add product icons",
    "category": "Product",
    "version": "18.0.1.0.0",
    "author": "Trey (www.trey.es), Nitrokey",
    "website": "https://github.com/Nitrokey/odoo-modules",
    "license": "AGPL-3",
    "depends": [
        "sale",
        "website_sale",
    ],
    "data": [
        "security/ir.model.access.csv",
        "views/product_icon_views.xml",
        "views/product_template_views.xml",
    ],
    "demo": [
        "demo/product_icon_demo.xml",
    ],
}
